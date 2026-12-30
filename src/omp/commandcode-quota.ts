/**
 * Command Code quota/usage + multi-key failover for omp.
 *
 * Ported from `commandcode-go-for-pi`
 * (https://github.com/gonegirl07/commandcode-go-for-pi, MIT).
 *
 * omp already ships a first-class `commandcode` provider — catalog entry, KDL
 * deployment contract (`providers/commandcode.kdl`), transport routing,
 * per-model effort ladders, and a 68-row pricing table. Registering a provider
 * *with* `models` REPLACES that model list (ModelRegistry filters existing rows
 * for the provider before appending), which is why the pi extension cannot be
 * reused as-is here. So this file registers `usage` and nothing else.
 *
 * Billing endpoints (Go/GOAT plans, verified 2026-09-14):
 *   GET /alpha/billing/credits        -> monthly remaining + rolling windows
 *   GET /alpha/billing/subscriptions  -> plan id and current period
 *
 * Multiple keys live in omp's own credential store (`agent.db`), so they are
 * shared with `/login commandcode` and the auth broker. `/cc-keys` manages
 * them, and an exhausted key is parked until the reset time the billing API
 * reports, which makes omp select the next key. `omp usage` renders the limits
 * below; a compact bar is shown under the editor whenever Command Code keys are
 * stored, including while another provider's model is selected.
 *
 * Install: copy this file into omp's extension directory
 * (`$PI_CODING_AGENT_DIR/extensions/`, default `~/.omp/agent/extensions/`).
 * Set `COMMANDCODE_BASE_URL` to point billing at a proxy or a test server.
 */

import { calculateCost, createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";

const BASE_URL = (process.env.COMMANDCODE_BASE_URL ?? "https://api.commandcode.ai").replace(/\/+$/, "");
const PROVIDER = "commandcode";
const REQUEST_TIMEOUT_MS = 10_000;
const WIDGET_ID = "cc-quota";
const REFRESH_MS = 60_000;

/** Documented monthly credit allowance per plan id, in USD. */
const MONTHLY_ALLOWANCE = {
	"individual-go": 10,
	"individual-go-v1": 10,
	"individual-goat": 70,
	"individual-pro": 80,
	"individual-max": 150,
	"individual-max-10x": 150,
	"individual-max-20x": 300,
};

/** Type guard: narrows to a usable finite number, else `undefined`. */
function finite(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseWindow(value) {
	if (!value || typeof value !== "object") return undefined;
	const used = finite(value.used);
	const cap = finite(value.cap);
	const resetAt = finite(value.resetAt);
	if (used === undefined || cap === undefined || resetAt === undefined) return undefined;
	// `exceeded` is null on the live API, not false — compare strictly.
	return { used, cap, exceeded: value.exceeded === true, resetAt };
}

export function parseCredits(data) {
	if (!data || typeof data !== "object") return undefined;
	if (!data.credits || typeof data.credits !== "object") return undefined;
	const monthlyCredits = finite(data.credits.monthlyCredits);
	if (monthlyCredits === undefined) return undefined;
	const windows =
		data.windowLimits && typeof data.windowLimits === "object" ? data.windowLimits : undefined;
	return {
		monthlyCredits,
		purchasedCredits: finite(data.credits.purchasedCredits) ?? 0,
		freeCredits: finite(data.credits.freeCredits) ?? 0,
		belowThreshold: data.credits.belowThreshold === true,
		limited: windows?.limited === true,
		fiveHour: windows ? parseWindow(windows.fiveHour) : undefined,
		weekly: windows ? parseWindow(windows.weekly) : undefined,
	};
}

export function parseSubscription(data) {
	if (!data || typeof data !== "object") return undefined;
	if (!data.data || typeof data.data !== "object") return undefined;
	const row = data.data;
	const planId = typeof row.planId === "string" ? row.planId : undefined;
	const status = typeof row.status === "string" ? row.status : undefined;
	const currentPeriodEnd =
		typeof row.currentPeriodEnd === "string" ? row.currentPeriodEnd : undefined;
	if (!planId && !status && !currentPeriodEnd) return undefined;
	return { planId, status, currentPeriodEnd };
}

// ---------------------------------------------------------------------------
// Key exhaustion
// ---------------------------------------------------------------------------

/**
 * How long a key stays parked: until the last of its exhausted quota windows
 * resets. `undefined` when the key still has room.
 */
export function exhaustionFrom(credits, subscription, now = Date.now()) {
	const blocked = [];
	const push = (window, reason) => {
		if (!window) return;
		if (!window.exceeded && window.used < window.cap) return;
		if (!(window.resetAt > now)) return;
		blocked.push({ resetAt: window.resetAt, reason });
	};
	push(credits.fiveHour, "5h");
	push(credits.weekly, "weekly");

	if (credits.monthlyCredits + credits.purchasedCredits + credits.freeCredits <= 0) {
		const periodEnd = subscription?.currentPeriodEnd ? Date.parse(subscription.currentPeriodEnd) : Number.NaN;
		blocked.push({
			resetAt: Number.isFinite(periodEnd) && periodEnd > now ? periodEnd : now + 6 * 60 * 60 * 1000,
			reason: "monthly",
		});
	}

	if (blocked.length === 0) return undefined;
	return {
		resetAt: Math.max(...blocked.map((entry) => entry.resetAt)),
		reason: blocked.map((entry) => entry.reason).join("+"),
	};
}

// ---------------------------------------------------------------------------
// UsageReport (what `omp usage` consumes)
// ---------------------------------------------------------------------------

function statusFor(used, limit, exceeded) {
	if (exceeded || used >= limit) return "exhausted";
	return used / limit >= 0.7 ? "warning" : "ok";
}

function windowLimit(id, label, window) {
	return {
		id,
		label,
		scope: { provider: PROVIDER, windowId: id },
		window: { id, label, resetsAt: window.resetAt, resetLabel: "resets" },
		amount: { used: window.used, limit: window.cap, unit: "usd" },
		status: statusFor(window.used, window.cap, window.exceeded),
	};
}

export function toUsageReport(credits, subscription, now) {
	const limits = [];

	if (credits.limited && credits.fiveHour) {
		limits.push(windowLimit("commandcode:usd:5h", "5 Hour", credits.fiveHour));
	}
	if (credits.limited && credits.weekly) {
		limits.push(windowLimit("commandcode:usd:7d", "Weekly", credits.weekly));
	}

	// The API reports monthly REMAINING credit, not the cap. Only attach a limit
	// when the plan id maps to a documented allowance; otherwise report remaining
	// spend without inventing a denominator.
	const allowance = subscription?.planId ? MONTHLY_ALLOWANCE[subscription.planId] : undefined;
	const monthNotes =
		allowance === undefined
			? ["Plan allowance not published for this plan; showing remaining credit."]
			: [subscription.planId];
	if (allowance === undefined) {
		limits.push({
			id: "commandcode:usd:month",
			label: "Monthly credits",
			scope: { provider: PROVIDER },
			amount: { remaining: credits.monthlyCredits, unit: "usd" },
			notes: monthNotes,
		});
	} else {
		const used = Math.max(0, allowance - credits.monthlyCredits);
		limits.push({
			id: "commandcode:usd:month",
			label: "Monthly credits",
			scope: { provider: PROVIDER, windowId: "commandcode:usd:month" },
			amount: { used, limit: allowance, remaining: credits.monthlyCredits, unit: "usd" },
			status: statusFor(used, allowance, false),
			notes: monthNotes,
		});
	}

	if (credits.purchasedCredits > 0 || credits.freeCredits > 0) {
		const notes = [];
		if (credits.purchasedCredits > 0) notes.push(`$${credits.purchasedCredits.toFixed(2)} purchased`);
		if (credits.freeCredits > 0) notes.push(`$${credits.freeCredits.toFixed(2)} free`);
		limits.push({
			id: "commandcode:usd:extra",
			label: "Extra credit",
			scope: { provider: PROVIDER },
			amount: { remaining: credits.purchasedCredits + credits.freeCredits, unit: "usd" },
			notes,
		});
	}

	const notes = [];
	if (subscription?.status && subscription.status !== "active") {
		notes.push(`Subscription status: ${subscription.status}`);
	}
	if (subscription?.currentPeriodEnd) {
		notes.push(`Cycle ends ${new Date(subscription.currentPeriodEnd).toDateString()}`);
	}
	if (credits.belowThreshold) notes.push("Credit balance is below the account threshold.");

	return { provider: PROVIDER, fetchedAt: now, limits, notes, raw: { credits, subscription } };
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

async function getJson(path, apiKey, signal) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await fetch(`${BASE_URL}${path}`, {
			headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
			signal: controller.signal,
		});
		if (!response.ok) return { ok: false, status: response.status };
		return { ok: true, data: await response.json() };
	} catch {
		return { ok: false };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/** Single fetch path shared by the usage provider, the bar, /cc-usage and /cc-keys. */
async function loadUsage(apiKey, signal) {
	const [creditsResult, subscriptionResult] = await Promise.all([
		getJson("/alpha/billing/credits", apiKey, signal),
		getJson("/alpha/billing/subscriptions", apiKey, signal),
	]);
	if (!creditsResult.ok) return { error: `credits endpoint returned ${creditsResult.status ?? "no response"}` };
	const credits = parseCredits(creditsResult.data);
	if (!credits) return { error: "credits response changed shape" };
	const subscription = subscriptionResult.ok ? parseSubscription(subscriptionResult.data) : undefined;
	return { credits, subscription, report: toUsageReport(credits, subscription, Date.now()) };
}

// ---------------------------------------------------------------------------
// Key pool (omp credential store)
// ---------------------------------------------------------------------------

function mask(key) {
	return key.length <= 14 ? key : `${key.slice(0, 8)}…${key.slice(-4)}`;
}

function formatReset(ms) {
	return new Date(ms).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

/** omp's auth storage, when this build exposes one to extensions. */
function authStore(ctx) {
	const storage = ctx?.modelRegistry?.authStorage;
	if (!storage) return undefined;
	if (typeof storage.listStoredCredentials === "function") return storage;
	if (typeof storage.credentials?.list === "function" && typeof storage.getApiKey === "function") return storage;
	return undefined;
}

function isPiStorage(storage) {
	return typeof storage.listStoredCredentials === "function";
}

function storedKeys(ctx) {
	const storage = authStore(ctx);
	if (!storage) return [];
	const rows = isPiStorage(storage) ? storage.listStoredCredentials(PROVIDER) : storage.credentials.list(PROVIDER);
	return rows
		.filter((row) => row?.credential?.type === "api_key" && typeof row.credential.key === "string")
		.map((row) => ({ id: row.id, key: row.credential.key }));
}

function sessionIdOf(ctx) {
	try {
		return ctx?.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

async function activeKey(ctx) {
	const storage = authStore(ctx);
	if (!storage) return undefined;
	try {
		return await storage.getApiKey(PROVIDER, sessionIdOf(ctx), {});
	} catch {
		return undefined;
	}
}

/** Park one key until `resetAt` so omp selects a sibling for later requests. */
async function parkKey(ctx, key, resetAt, reason, log) {
	const storage = authStore(ctx);
	if (!storage) return false;
	const params = {
		apiKey: key,
		retryAfterMs: Math.max(60_000, resetAt - Date.now()),
		providerTimed: true,
	};
	try {
		let result;
		if (typeof storage.markUsageLimitReached === "function") {
			result = await storage.markUsageLimitReached(PROVIDER, sessionIdOf(ctx), params);
		} else if (typeof storage.limits?.markReached === "function") {
			result = await storage.limits.markReached(PROVIDER, sessionIdOf(ctx), params);
		} else {
			return false;
		}
		log?.(`parked ${mask(key)} (${reason}) until ${formatReset(resetAt)}: ${JSON.stringify(result)}`);
		return true;
	} catch (error) {
		log?.(`park ${mask(key)} failed: ${String(error)}`);
		return false;
	}
}

/**
 * Walks the stored keys in omp's selection order, parking every key whose
 * 5-hour, weekly, or monthly quota is spent. Returns the key omp would use
 * next, or `undefined` when nothing is left.
 */
async function ensureUsableKey(ctx, log) {
	const storage = authStore(ctx);
	if (!storage) return { active: undefined, parked: [], total: 0 };

	const seen = new Set();
	const parked = [];
	for (let attempt = 0; attempt <= storedKeys(ctx).length; attempt++) {
		const active = await activeKey(ctx);
		if (!active || seen.has(active)) break;
		seen.add(active);

		const usage = await loadUsage(active);
		const exhaustion = usage.credits ? exhaustionFrom(usage.credits, usage.subscription) : undefined;
		if (!exhaustion) {
			return {
				active,
				usage,
				parked,
				total: storedKeys(ctx).length,
			};
		}
		await parkKey(ctx, active, exhaustion.resetAt, exhaustion.reason, log);
		parked.push({ key: active, ...exhaustion });
	}

	return { active: await activeKey(ctx), parked, total: storedKeys(ctx).length };
}

/**
 * Fetches usage for EVERY stored key in parallel and parks the exhausted ones.
 * Returns one entry per key (in store order) so the widget can show them all,
 * not just the single active key — "check enough for however many accounts".
 */
async function loadAllUsage(ctx, log) {
	const keys = storedKeys(ctx);
	if (keys.length === 0) return { entries: [], active: undefined, total: 0 };

	const active = await activeKey(ctx);
	const entries = await Promise.all(
		keys.map(async (entry) => {
			const usage = await loadUsage(entry.key);
			if (!usage.credits) return { ...entry, isActive: entry.key === active, usage: undefined, error: usage.error };
			const exhaustion = exhaustionFrom(usage.credits, usage.subscription);
			if (exhaustion) await parkKey(ctx, entry.key, exhaustion.resetAt, exhaustion.reason, log);
			return { ...entry, isActive: entry.key === active, usage, exhaustion, error: undefined };
		}),
	);
	return { entries, active, total: keys.length };
}

// ---------------------------------------------------------------------------
// Quota bar + /cc-usage report
// ---------------------------------------------------------------------------

const BAR_WIDTH = 10;
const BAR_LABELS = { "commandcode:usd:5h": "5h", "commandcode:usd:7d": "Wk" };

export function formatBarSegment(label, used, limit, exhausted, paint) {
	if (!(limit > 0)) return undefined;
	const ratio = Math.min(1, Math.max(0, used / limit));
	const filled = Math.round(ratio * BAR_WIDTH);
	const bar = "▓".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
	const body = `${bar} ${String(Math.round(ratio * 100)).padStart(2)}%`;
	const kind = exhausted || ratio >= 0.9 ? "error" : ratio >= 0.7 ? "warning" : "success";
	return `${label} ${paint ? paint(kind, body) : body}`;
}

export function formatQuotaBar(report, paint) {
	const segments = [];
	for (const limit of report.limits) {
		const segment = formatBarSegment(
			BAR_LABELS[limit.id] ?? "Mo",
			limit.amount.used ?? 0,
			limit.amount.limit ?? 0,
			limit.status === "exhausted",
			paint,
		);
		if (segment) segments.push(segment);
	}
	return segments.join("   ");
}

export function formatReport(report) {
	const lines = ["Command Code"];
	for (const limit of report.limits) {
		const { used, limit: cap, remaining } = limit.amount;
		if (cap === undefined) {
			lines.push(`${limit.label.padEnd(16)}  $${(remaining ?? 0).toFixed(2)} left`);
			continue;
		}
		const reset = limit.window?.resetsAt
			? `    ${limit.status === "exhausted" ? "exceeded, reset" : "reset"} ${new Date(
					limit.window.resetsAt,
				).toLocaleString("en-US", {
					month: "short",
					day: "numeric",
					hour: "2-digit",
					minute: "2-digit",
					hour12: false,
				})}`
			: "";
		const cap$ = Number.isInteger(cap) ? `$${cap}` : `$${cap.toFixed(2)}`;
		lines.push(`${limit.label.padEnd(16)}  $${(used ?? 0).toFixed(2)} / ${cap$}${reset}`);
	}
	for (const note of report.notes ?? []) lines.push(note);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// /alpha/generate transport
//
// omp's bundled commandcode provider talks to /provider/v1, which the Go plan
// rejects with 403 ("only ... the Command Code harness"). The official CLI and
// the pi extension use the native /alpha/generate envelope instead, so the
// provider-level `stream` hook below sends that same request.
// ---------------------------------------------------------------------------

const GENERATE_ENDPOINT = "/alpha/generate";
const COMMAND_CODE_VERSION = "1.99.0";
const DEEPSEEK_THINKING = { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" };
const DEEPSEEK_THINKING_MODELS = new Set(["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-flash"]);
const QUOTA_ERROR_RE = /quota|credit|insufficient|exceed|balance|limit/i;

function stringifyUnknown(value) {
	if (value instanceof Error) return value.message || value.stack || "Error";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return "Unknown error (non-serializable)";
	}
}

function parseJsonLine(line, lineNumber) {
	try {
		return JSON.parse(line);
	} catch (error) {
		const preview = line.length > 240 ? `${line.slice(0, 240)}...` : line;
		throw new Error(`Malformed Command Code NDJSON at line ${lineNumber}: ${preview} (${stringifyUnknown(error)})`);
	}
}

async function* ndjsonLines(body) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let lineNumber = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let nl;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			lineNumber += 1;
			yield parseJsonLine(line, lineNumber);
		}
	}
	buffer = buffer.trim();
	if (buffer) {
		lineNumber += 1;
		yield parseJsonLine(buffer, lineNumber);
	}
}

function staticConfig() {
	return {
		workingDir: process.cwd(),
		date: new Date().toISOString().slice(0, 10),
		environment: "production",
		structure: [],
		isGitRepo: false,
		currentBranch: "",
		mainBranch: "",
		gitStatus: "",
		recentCommits: [],
	};
}

function convertMessages(messages) {
	const out = [];
	const toolNameById = new Map();
	for (const msg of messages ?? []) {
		if (msg.role === "user") {
			const content = [];
			if (typeof msg.content === "string") {
				content.push({ type: "text", text: msg.content });
			} else {
				for (const block of msg.content ?? []) {
					if (block.type === "text") content.push({ type: "text", text: block.text });
					else if (block.type === "image")
						content.push({
							type: "image",
							image: `data:${block.mimeType};base64,${block.data}`,
							mediaType: block.mimeType,
						});
				}
			}
			if (content.length > 0) out.push({ role: "user", content });
		} else if (msg.role === "assistant") {
			const content = [];
			for (const block of msg.content ?? []) {
				if (block.type === "text") {
					if (block.text) content.push({ type: "text", text: block.text });
				} else if (block.type === "toolCall") {
					toolNameById.set(block.id, block.name);
					content.push({
						type: "tool-call",
						toolCallId: block.id,
						toolName: block.name,
						input: block.arguments ?? {},
					});
				}
			}
			if (content.length > 0) out.push({ role: "assistant", content });
		} else if (msg.role === "toolResult") {
			const text = (msg.content ?? [])
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("");
			const block = {
				type: "tool-result",
				toolCallId: msg.toolCallId,
				toolName: toolNameById.get(msg.toolCallId) ?? msg.toolName ?? "unknown",
				output: { type: msg.isError ? "error-text" : "text", value: text },
			};
			const last = out[out.length - 1];
			if (last && last.role === "tool") last.content.push(block);
			else out.push({ role: "tool", content: [block] });
		}
	}
	return out;
}

function reasoningEffortFor(model, options) {
	if (!DEEPSEEK_THINKING_MODELS.has(model.id)) return undefined;
	const requested = options?.reasoning;
	if (!requested) return undefined;
	const mapped = DEEPSEEK_THINKING[requested];
	return typeof mapped === "string" ? mapped : undefined;
}

class CommandCodeRequestError extends Error {
	constructor(status, message) {
		super(message);
		this.name = "CommandCodeRequestError";
		this.status = status;
	}
}

async function sendGenerateRequest(apiKey, payload, sessionId, signal) {
	const response = await fetch(`${BASE_URL}${GENERATE_ENDPOINT}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
			Accept: "application/x-ndjson",
			"User-Agent": "cli",
			"x-cli-environment": "production",
			"x-cli-surface": "cli",
			"x-cli-surface-version": COMMAND_CODE_VERSION,
			"x-command-code-version": COMMAND_CODE_VERSION,
			"x-session-id": sessionId,
			...(process.env.CMD_ZDR === "1" ? { "x-cmd-zdr": "1" } : {}),
		},
		body: payload,
		signal,
	});
	const body = response.body;
	if (!response.ok || !body) {
		let detail = "";
		try {
			detail = await response.text();
		} catch {}
		throw new CommandCodeRequestError(
			response.status,
			`Command Code ${response.status}: ${detail || response.statusText}`,
		);
	}
	return body;
}

function toolEventId(event) {
	return event.id ?? event.toolCallId;
}

function toolEventName(event) {
	return event.toolName ?? event.name ?? "";
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi) {
	let timer;
	let widgetCtx;
	let visible = false;
	let generation = 0;
	let lastCheck = { key: undefined, at: 0 };

	const paint = (kind, text) => (widgetCtx?.ui?.theme?.fg ? widgetCtx.ui.theme.fg(kind, text) : text);
	const debug = (message) => pi.logger?.debug?.(`commandcode keys: ${message}`);

	/** Index of `key` in the stored pool (1-based), for the `#n/m` label. */
	function keyIndex(ctx, key) {
		if (!key) return undefined;
		const keys = storedKeys(ctx);
		if (keys.length < 2) return undefined;
		const index = keys.findIndex((entry) => entry.key === key);
		return index === -1 ? undefined : { index: index + 1, total: keys.length };
	}

	/**
	 * Parks keys whose quota is spent so the next request picks one that has
	 * room. Cheap when the pool has a single key or was just checked, so it can
	 * run before every provider request.
	 */
	async function enforceQuota(ctx, { force = false } = {}) {
		if (storedKeys(ctx).length === 0) return undefined;
		const active = await activeKey(ctx);
		if (!active) return undefined;
		if (!force && active === lastCheck.key && Date.now() - lastCheck.at < REFRESH_MS) return undefined;
		lastCheck = { key: active, at: Date.now() };
		return ensureUsableKey(ctx, debug);
	}

	async function refresh(ctx) {
		if (ctx) widgetCtx = ctx;
		if (!widgetCtx?.hasUI) return;
		// Shown regardless of the selected model's provider so quota stays
		// visible while another provider (e.g. anthropic) is in use.
		const mine = ++generation;

		// Check EVERY stored key and park the exhausted ones, so the widget shows
		// usage for however many accounts exist — not just the single active key.
		const { entries, active, total } = await loadAllUsage(widgetCtx, debug);
		if (mine !== generation) return;

		if (entries.length === 0) {
			if (visible) {
				widgetCtx.ui.setWidget(WIDGET_ID, undefined);
				visible = false;
			}
			return;
		}

		// Render one row per key so every account's quota is visible.
		const rows = [];
		for (const entry of entries) {
			const idx = entries.findIndex((e) => e.key === entry.key);
			const marker = entry.isActive ? "→" : " ";
			if (!entry.usage?.report) {
				rows.push(`${marker} #${idx + 1}/${total} ${mask(entry.key)}  (usage unavailable${entry.error ? `: ${entry.error}` : ""})`);
				continue;
			}
			const line = formatQuotaBar(entry.usage.report, paint);
			if (!line) continue;
			rows.push(`${marker} #${idx + 1}/${total} ${mask(entry.key)}  ${line}`);
		}
		if (rows.length === 0) {
			if (visible) {
				widgetCtx.ui.setWidget(WIDGET_ID, undefined);
				visible = false;
			}
			return;
		}
		widgetCtx.ui.setWidget(WIDGET_ID, rows, { placement: "belowEditor" });
		visible = true;
	}

	/** Key pool for one stream: the key omp resolved first, then the rest of the stored pool. */
	function candidateKeys(options) {
		const primary =
			typeof options?.apiKey === "string" && options.apiKey && !/^\$?COMMAND_?CODE_API_KEY$/.test(options.apiKey)
				? options.apiKey
				: process.env.COMMAND_CODE_API_KEY || process.env.COMMANDCODE_API_KEY;
		const keys = [];
		if (primary) keys.push(primary);
		if (widgetCtx) {
			for (const entry of storedKeys(widgetCtx)) {
				if (!keys.includes(entry.key)) keys.push(entry.key);
			}
		}
		return keys;
	}

	async function noteKeyFailure(key, error) {
		let rotate;
		if (error instanceof CommandCodeRequestError) {
			rotate = error.status === 401 || error.status === 402 || error.status === 403 || error.status === 429;
		} else {
			rotate = QUOTA_ERROR_RE.test(stringifyUnknown(error));
		}
		if (!rotate) return false;
		let resetAt = Date.now() + 60_000;
		let reason = "rate limited";
		try {
			const usage = await loadUsage(key);
			const exhaustion = usage.credits ? exhaustionFrom(usage.credits, usage.subscription) : undefined;
			if (exhaustion) {
				resetAt = exhaustion.resetAt;
				reason = exhaustion.reason;
			}
		} catch {}
		if (widgetCtx) await parkKey(widgetCtx, key, resetAt, reason, debug);
		return true;
	}

	/** Provider-level stream: send the official CLI's /alpha/generate envelope instead of /provider/v1. */
	function streamCommandCodeGenerate(model, context, options) {
		const stream = createAssistantMessageEventStream();
		(async () => {
			const output = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			try {
				const candidates = candidateKeys(options);
				if (candidates.length === 0) {
					throw new Error(
						"No Command Code API key. Run /login commandcode, or add one with /cc-keys add user_...",
					);
				}
				stream.push({ type: "start", partial: output });

				const tools = (context.tools ?? []).map((t) => ({
					name: t.name,
					description: t.description,
					input_schema: t.parameters,
				}));
				const reasoningEffort = reasoningEffortFor(model, options);
				const systemPrompt = Array.isArray(context.systemPrompt)
					? context.systemPrompt.join("\n\n")
					: (context.systemPrompt ?? "");
				const body = {
					config: staticConfig(),
					memory: "",
					taste: null,
					skills: null,
					permissionMode: "standard",
					params: {
						model: model.id,
						system: systemPrompt,
						messages: convertMessages(context.messages),
						tools,
						max_tokens: options?.maxTokens ?? model.maxTokens ?? 8192,
						...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
						...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
						stream: true,
					},
				};

				const sessionId = options?.sessionId ?? crypto.randomUUID();
				const payload = JSON.stringify(body);

				// One request per key, rotating only while nothing has streamed yet.
				let attempts = 0;
				let lastError;
				retry: for (const key of candidates) {
					attempts += 1;
					let source;
					try {
						source = await sendGenerateRequest(key, payload, sessionId, options?.signal);
					} catch (error) {
						lastError = error;
						if (await noteKeyFailure(key, error)) continue retry;
						throw error;
					}

					const idToIndex = new Map();
					const toolJsonByIndex = new Map();
					const endedToolCalls = new Set();
					let sawTerminalEvent = false;

					for await (const event of ndjsonLines(source)) {
						if (!event || typeof event !== "object") continue;
						const type = event.type;
						if (!type) continue;

						switch (type) {
							case "reasoning-start": {
								output.content.push({ type: "thinking", thinking: "" });
								const idx = output.content.length - 1;
								idToIndex.set(event.id, idx);
								stream.push({ type: "thinking_start", contentIndex: idx, partial: output });
								break;
							}
							case "reasoning-delta": {
								const idx = idToIndex.get(event.id);
								if (idx === undefined) break;
								const block = output.content[idx];
								if (block.type !== "thinking") break;
								const delta = event.text ?? "";
								block.thinking += delta;
								stream.push({ type: "thinking_delta", contentIndex: idx, delta, partial: output });
								break;
							}
							case "reasoning-end": {
								const idx = idToIndex.get(event.id);
								if (idx === undefined) break;
								const block = output.content[idx];
								if (block.type !== "thinking") break;
								stream.push({
									type: "thinking_end",
									contentIndex: idx,
									content: block.thinking,
									partial: output,
								});
								break;
							}
							case "text-start": {
								output.content.push({ type: "text", text: "" });
								const idx = output.content.length - 1;
								idToIndex.set(event.id, idx);
								stream.push({ type: "text_start", contentIndex: idx, partial: output });
								break;
							}
							case "text-delta": {
								const idx = idToIndex.get(event.id);
								if (idx === undefined) break;
								const block = output.content[idx];
								if (block.type !== "text") break;
								const delta = event.text ?? "";
								block.text += delta;
								stream.push({ type: "text_delta", contentIndex: idx, delta, partial: output });
								break;
							}
							case "text-end": {
								const idx = idToIndex.get(event.id);
								if (idx === undefined) break;
								const block = output.content[idx];
								if (block.type !== "text") break;
								stream.push({
									type: "text_end",
									contentIndex: idx,
									content: block.text,
									partial: output,
								});
								break;
							}
							case "tool-input-start": {
								const id = toolEventId(event);
								if (!id) break;
								output.content.push({
									type: "toolCall",
									id,
									name: toolEventName(event),
									arguments: {},
								});
								const idx = output.content.length - 1;
								idToIndex.set(id, idx);
								toolJsonByIndex.set(idx, "");
								stream.push({ type: "toolcall_start", contentIndex: idx, partial: output });
								break;
							}
							case "tool-input-delta": {
								const id = toolEventId(event);
								if (!id) break;
								const idx = idToIndex.get(id);
								if (idx === undefined) break;
								const block = output.content[idx];
								if (block.type !== "toolCall") break;
								const delta = event.delta ?? "";
								const acc = (toolJsonByIndex.get(idx) ?? "") + delta;
								toolJsonByIndex.set(idx, acc);
								try {
									block.arguments = JSON.parse(acc);
								} catch {}
								stream.push({ type: "toolcall_delta", contentIndex: idx, delta, partial: output });
								break;
							}
							case "tool-input-end":
							case "tool-call": {
								const id = toolEventId(event);
								if (!id) break;
								let idx = idToIndex.get(id);
								if (idx === undefined) {
									output.content.push({
										type: "toolCall",
										id,
										name: toolEventName(event),
										arguments: {},
									});
									idx = output.content.length - 1;
									idToIndex.set(id, idx);
									stream.push({ type: "toolcall_start", contentIndex: idx, partial: output });
								}
								const block = output.content[idx];
								if (block.type !== "toolCall") break;
								const completeInput = event.input ?? event.args;
								if (completeInput && typeof completeInput === "object") {
									block.arguments = completeInput;
								} else {
									const acc = toolJsonByIndex.get(idx) ?? "";
									if (acc) {
										try {
											block.arguments = JSON.parse(acc);
										} catch {}
									}
								}
								if (endedToolCalls.has(idx)) break;
								endedToolCalls.add(idx);
								stream.push({
									type: "toolcall_end",
									contentIndex: idx,
									toolCall: {
										type: "toolCall",
										id: block.id,
										name: block.name,
										arguments: block.arguments,
									},
									partial: output,
								});
								break;
							}
							case "finish-step":
							case "finish": {
								sawTerminalEvent = true;
								const usage = event.usage ?? event.totalUsage;
								if (usage) {
									const totalInputTokens = usage.inputTokens ?? usage.input_tokens ?? 0;
									const cacheReadTokens =
										usage.cachedInputTokens ??
										usage.inputTokenDetails?.cacheReadTokens ??
										usage.raw?.prompt_cache_hit_tokens ??
										0;
									output.usage.input = Math.max(0, totalInputTokens - cacheReadTokens);
									output.usage.output = usage.outputTokens ?? usage.output_tokens ?? 0;
									output.usage.cacheRead = cacheReadTokens;
									output.usage.cacheWrite = 0;
									output.usage.totalTokens =
										output.usage.input + output.usage.output + output.usage.cacheRead;
									calculateCost(model, output.usage);
								}
								const reason = event.finishReason ?? event.rawFinishReason;
								const sawToolCall = output.content.some((b) => b.type === "toolCall");
								if (reason === "length") output.stopReason = "length";
								else if (reason === "tool-calls" || reason === "tool_calls" || reason === "tool_use")
									output.stopReason = "toolUse";
								else if (sawToolCall) output.stopReason = "toolUse";
								else output.stopReason = "stop";
								break;
							}
							case "error": {
								const streamError = new Error(
									event.message ??
										(event.error === undefined
											? "Command Code stream error"
											: stringifyUnknown(event.error)),
								);
								if (output.content.length === 0 && (await noteKeyFailure(key, streamError))) {
									continue retry;
								}
								throw streamError;
							}
						}
					}
					if (!sawTerminalEvent) throw new Error("Command Code stream ended before a terminal event");
					lastError = undefined;
					break;
				}
				if (lastError !== undefined) {
					throw attempts > 1
						? new Error(`Command Code tried ${attempts} of ${candidates.length} keys: ${stringifyUnknown(lastError)}`)
						: lastError;
				}

				stream.push({
					type: "done",
					reason: output.stopReason,
					message: output,
				});
				stream.end();
			} catch (error) {
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				output.errorMessage = stringifyUnknown(error);
				stream.push({ type: "error", reason: output.stopReason, error: output });
				stream.end();
			}
		})();
		return stream;
	}

	pi.registerProvider(PROVIDER, {
		// No `models`, no `baseUrl`: the bundled provider keeps its catalog, KDL
		// pricing, and routing. `stream` swaps only the transport, and `usage`
		// attaches the billing limits.
		stream: streamCommandCodeGenerate,
		usage: {
			id: PROVIDER,
			validatesCredentials: true,
			async fetchUsage(params, ctx) {
				const apiKey = params.credential?.apiKey ?? params.credential?.accessToken;
				if (!apiKey) return null;
				const { report, error } = await loadUsage(apiKey, params.signal);
				if (!report) ctx?.logger?.warn?.(`commandcode usage: ${error}`);
				return report ?? null;
			},
		},
	});

	pi.registerCommand("cc-usage", {
		description: "Show Command Code plan credits and usage limits",
		async handler(_args, ctx) {
			const { active, parked, total } = await ensureUsableKey(ctx, debug);
			const apiKey = active ?? (await activeKey(ctx));
			if (!apiKey) {
				ctx.ui.notify(
					"No Command Code credential. Run /login commandcode, or set COMMAND_CODE_API_KEY.",
					"error",
				);
				return;
			}
			const { report, error } = await loadUsage(apiKey);
			if (!report) {
				ctx.ui.notify(`Command Code billing request failed: ${error}.`, "error");
				return;
			}
			const position = keyIndex(ctx, apiKey);
			const lines = [formatReport(report)];
			if (position) lines.push(`Key               #${position.index}/${position.total}  ${mask(apiKey)}`);
			if (parked.length > 0) {
				lines.push(
					`Parked            ${parked.map((entry) => `${mask(entry.key)} (${entry.reason}, reset ${formatReset(entry.resetAt)})`).join(", ")}`,
				);
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("cc-keys", {
		description: "List, add, or remove Command Code API keys used for quota failover",
		async handler(args, ctx) {
			const storage = authStore(ctx);
			if (!storage) {
				ctx.ui.notify("This omp build does not expose credential storage to extensions.", "error");
				return;
			}
			const [subcommand, ...rest] = String(args ?? "").trim().split(/\s+/);
			const keys = storedKeys(ctx);
			const active = await activeKey(ctx);

			if (subcommand === "add") {
				const key = rest.join("").trim();
				if (!key) {
					ctx.ui.notify("Usage: /cc-keys add user_...", "error");
					return;
				}
				if (keys.some((entry) => entry.key === key)) {
					ctx.ui.notify(`Key ${mask(key)} is already stored.`, "info");
					return;
				}
				if (isPiStorage(storage)) {
					await storage.set(PROVIDER, [
						...storage.listStoredCredentials(PROVIDER).map((row) => row.credential),
						{ type: "api_key", key, source: "login" },
					]);
					await storage.reload?.();
				} else {
					await storage.credentials.upsert(PROVIDER, { type: "api_key", key, source: "login" });
				}
				ctx.ui.notify(`Added Command Code key ${mask(key)}.`, "info");
				return;
			}

			if (subcommand === "remove") {
				const target = rest[0] ?? "";
				const index = /^\d+$/.test(target) ? Number(target) : Number.NaN;
				const entry = keys[index - 1];
				if (!entry) {
					ctx.ui.notify(`Usage: /cc-keys remove <1-${keys.length}>`, "error");
					return;
				}
				if (isPiStorage(storage)) {
					await storage.removeCredential(PROVIDER, entry.id);
					await storage.reload?.();
				} else {
					await storage.credentials.removeById(PROVIDER, entry.id);
				}
				ctx.ui.notify(`Removed Command Code key ${mask(entry.key)}.`, "info");
				return;
			}

			const lines = [`Command Code keys  ${keys.length}${keys.length ? `  (active: #${keys.findIndex((entry) => entry.key === active) + 1 || "-"})` : ""}`];
			keys.forEach((entry, index) => {
				const state = entry.key === active ? "in use" : "ready";
				lines.push(
					`${entry.key === active ? "→" : " "} ${index + 1}  ${mask(entry.key).padEnd(20)} ${state}`,
				);
			});
			const envKey = process.env.COMMAND_CODE_API_KEY || process.env.COMMANDCODE_API_KEY;
			if (keys.length === 0 && envKey) {
				lines.push("Only the environment key is configured; /cc-keys needs stored keys.");
			}
			lines.push("Add: /cc-keys add user_...   Remove: /cc-keys remove <n>");
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// Park spent keys before omp resolves the credential for a turn or request.
	pi.on("before_agent_start", async (_event, ctx) => {
		widgetCtx = ctx ?? widgetCtx;
		await enforceQuota(ctx);
	});

	pi.on("before_provider_request", async (_event, ctx) => {
		widgetCtx = ctx ?? widgetCtx;
		if (ctx?.model?.provider !== PROVIDER) return;
		await enforceQuota(ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		clearInterval(timer);
		await enforceQuota(ctx, { force: true });
		const tick = () => void refresh();
		timer = typeof ctx?.setInterval === "function" ? ctx.setInterval(tick, REFRESH_MS) : setInterval(tick, REFRESH_MS);
		timer?.unref?.();
		await refresh(ctx);
	});

	pi.on("agent_end", async (_event, ctx) => {
		await refresh(ctx);
	});

	// A quota rejection that still reached the gateway: park that key so the next
	// request (and any retry that re-resolves credentials) uses a sibling.
	// auto_retry_start carries no provider — gate on the session model so a
	// quota error from another provider (e.g. a lyber 429) cannot park a
	// healthy Command Code key.
	pi.on("auto_retry_start", async (event, ctx) => {
		widgetCtx = ctx ?? widgetCtx;
		if (ctx?.model?.provider !== PROVIDER) return;
		const message = String(event?.errorMessage ?? "");
		if (!/quota|credit|insufficient|exceed|balance|limit/i.test(message)) return;
		const key = await activeKey(ctx);
		if (!key) return;
		const usage = await loadUsage(key);
		const exhaustion = usage.credits
			? exhaustionFrom(usage.credits, usage.subscription)
			: { resetAt: Date.now() + 60_000, reason: "rate limited" };
		await parkKey(ctx, key, exhaustion.resetAt, exhaustion.reason, debug);
	});

	pi.on("session_shutdown", () => {
		const clear = widgetCtx?.clearTimer;
		if (timer) {
			if (typeof clear === "function") clear.call(widgetCtx, timer);
			else clearInterval(timer);
		}
		timer = undefined;
		widgetCtx = undefined;
		visible = false;
		lastCheck = { key: undefined, at: 0 };
		generation += 1;
	});
}
