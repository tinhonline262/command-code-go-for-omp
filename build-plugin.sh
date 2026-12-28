#!/usr/bin/env bash
#
# build-plugin.sh — package the commandcode-go-for-pi omp plugin into a
# curl-installable tarball + content manifest.
#
# The source of truth is ./src (itself a copy of the omp plugin repository
# installed at ~/.omp/plugins/node_modules/commandcode-go-for-pi, with the omp
# extension omp/commandcode-quota.ts — the version currently working on this
# machine). Host the two artifacts next to install.sh:
#
#   https://HOST/omp-commandcode-plugin/commandcode-go-for-pi.omp.tgz
#   https://HOST/omp-commandcode-plugin/sha256.txt             (optional)
#
# Install on another machine:
#
#   curl -fsSL https://HOST/omp-commandcode-plugin/install.sh | bash
#
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src="$here/src"
out="$here/out"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/omp-plugin.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

for f in package.json README.md LICENSE index.ts tsconfig.json omp/commandcode-quota.ts test; do
	[[ -e "$src/$f" ]] || { echo "error: missing src/$f" >&2; exit 1; }
done

# Validate the manifest omp will read.
node -e 'const p=require("./src/package.json"); if(!p.omp?.extensions?.length){console.error("no omp.extensions");process.exit(1)} console.log("manifest ok:", p.name, p.version)' >/dev/null

# Sync src into staging (no node_modules / junk).
staged="$tmp/pkg"
mkdir -p "$staged/omp"
cp "$src/package.json" "$src/README.md" "$src/LICENSE" "$src/index.ts" "$src/tsconfig.json" "$staged/"
cp "$src/omp/commandcode-quota.ts" "$staged/omp/"
cp -R "$src/test" "$staged/test"
mkdir -p "$out"

version="$(node -p 'require("./src/package.json").version')"
tar -C "$tmp" -czf "$out/commandcode-go-for-pi.omp.tgz" pkg
shasum -a 256 "$out/commandcode-go-for-pi.omp.tgz" | awk '{print $1}' > "$out/sha256.txt"

cat > "$out/manifest.json" <<EOF
{
  "name": "commandcode-go-for-pi",
  "version": "$version",
  "target": "omp",
  "extension": "omp/commandcode-quota.ts",
  "archive": "commandcode-go-for-pi.omp.tgz",
  "sha256": "$(cat "$out/sha256.txt")"
}
EOF

echo "Built:"
echo "  $out/commandcode-go-for-pi.omp.tgz"
echo "  $out/sha256.txt"
echo "  $out/manifest.json"