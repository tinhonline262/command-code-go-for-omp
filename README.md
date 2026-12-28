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

Host `install.sh` + `commandcode-go-for-pi.omp.tgz` + `sha256.txt` cùng thư mục,
rồi:

```console
curl -fsSL https://HOST/v1/install.sh | bash
```

Nếu artifacts ở đường dẫn khác:

```console
PLUGIN_BASE_URL=https://HOST/path \
  curl -fsSL https://HOST/v1/install.sh | bash
```

Sau khi cài: restart omp hoặc `/reload`, rồi check:

```console
/cc-usage
/cc-keys add user_...
/cc-keys
```

## Rebuild sau khi sửa extension

```console
bash build-plugin.sh
```

rồi push lại `out/` (tarball + sha256 đổi).

## Verified

- Mock test 2 key (bun): mỗi tài khoản hiện 1 dòng quota, active key đánh dấu `→`.
- `omp plugin doctor --load-extensions`: 5 ok, 0 errors.
- Chạy thật `omp --model=commandcode/...`: model resolve + phản hồi bình thường.

## License

MIT — xem `src/LICENSE`.