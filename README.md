# omp-commandcode-plugin

Curl-installable omp (Oh My Pi / Paseo) plugin for the Command Code provider:
`/alpha/generate` transport, quota bar per account, `/cc-usage`, `/cc-keys`
multi-key failover.

## Nội dung

| Path | Vai trò |
|---|---|
| `src/` | Plugin nguồn (bản sao `commandcode-go-for-pi`, omp variant `omp/commandcode-quota.ts`) |
| `out/commandcode-go-for-pi.omp.tgz` | Plugin đóng gói để host |
| `out/sha256.txt`, `out/manifest.json` | Integrity + metadata |
| `install.sh` | Curl installer |
| `build-plugin.sh` | Rebuild `out/` từ `src/` |

## Cài trên máy/server khác

Deploy tự động qua GitHub Actions lên `command-code.tkerouters.tech` (nginx +
Cloudflare + HTTPS). Cài trên bất kỳ máy nào:

```console
curl -fsSL https://command-code.tkerouters.tech/install.sh | bash
```

Nếu muốn trỏ artifacts ở nơi khác:

```console
PLUGIN_BASE_URL=https://command-code.tkerouters.tech \
  curl -fsSL https://command-code.tkerouters.tech/install.sh | bash
```

Sau khi cài: restart omp hoặc `/reload`, rồi check:

```console
/cc-usage
/cc-keys add user_...
/cc-keys
```

## Deploy / Rebuild sau khi sửa extension

Push lên `main` → GitHub Actions tự build tarball + ssh/scp lên VPS
(`139.162.57.181` qua tailscale `100.68.150.87:1980`) → reload nginx. Tự build cục bộ:

```console
bash build-plugin.sh
```

## CICD

- Workflow: `.github/workflows/deploy.yml` (push `main` hoặc `workflow_dispatch`).
- Secrets cần: `TAILSCALE_AUTHKEY`, `VPS_SSH_KEY` (deploy key SSH).
- Nginx site (VPS): `command-code.tkerouters.tech` → `/var/www/omp-commandcode-plugin`, certbot TLS tự gia hạn.

## Verified

- Mock test 2 key (bun): mỗi tài khoản hiện 1 dòng quota, active key đánh dấu `→`.
- `omp plugin doctor --load-extensions`: 5 ok, 0 errors.
- Chạy thật `omp --model=commandcode/...`: model resolve + phản hồi bình thường.

## License

MIT — xem `src/LICENSE`.