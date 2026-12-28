<a id="readme-top"></a>

[![CI][ci-shield]][ci-url]
[![License][license-shield]][license-url]
[![Contributors][contributors-shield]][contributors-url]
[![Issues][issues-shield]][issues-url]

# Command Code Go cho omp

Plugin cài được bằng một dòng `curl` cho **omp** (Oh My Pi / Paseo): dùng Command Code Go/GOAT làm provider
với transport `/alpha/generate`, thanh quota cho từng tài khoản, `/cc-usage` và `/cc-keys` để tự chuyển
(key failover) khi hết hạn mức.

**[command-code.tkerouters.tech][web-url]** · [Báo lỗi][bug-url] · [Đề xuất tính năng][feature-url]

> **Trạng thái:** đang chạy được. Mỗi tài khoản Command Code hiện một dòng quota; có bao nhiêu tài khoản thì
> check đủ bấy nhiêu.

<details>
  <summary>Mục lục</summary>
  <ol>
    <li><a href="#về-dự-án">Về dự án</a></li>
    <li><a href="#bắt-đầu">Bắt đầu</a></li>
    <li><a href="#sử-dụng">Sử dụng</a></li>
    <li><a href="#cách-hoạt-động">Cách hoạt động</a></li>
    <li><a href="#phát-triển">Phát triển</a></li>
    <li><a href="#đóng-góp">Đóng góp</a></li>
    <li><a href="#giấy-phép">Giấy phép</a></li>
    <li><a href="#ghi-nhận">Ghi nhận</a></li>
  </ol>
</details>

## Về dự án

omp đã có sẵn provider `commandcode`, nhưng route `/provider/v1` bị plan Go chặn. Plugin này đính kèm vào
provider đó, gửi đúng envelope `/alpha/generate` như CLI chính thức, đọc quota từ billing API, và quản lý
nhiều key: key nào hết hạn mức thì được "park" tới lúc reset, omp tự chọn key còn dung lượng.

- Cài một lệnh: `curl -fsSL https://command-code.tkerouters.tech/install.sh | bash`.
- Thanh quota hiện **mỗi tài khoản một dòng** dưới editor; active key đánh dấu `→`.
- `/cc-usage` in chi tiết giới hạn; `/cc-keys` thêm/bớt key; key hết quota tự động được parked.
- Không thay catalog, định giá hay routing của provider `commandcode` sẵn có.

### Công nghệ

- TypeScript (extension omp), chạy trên Node 22+.
- Bash cho `install.sh` / `build-plugin.sh`.
- GitHub Actions (CI + deploy), Nginx + Cloudflare để phục vụ artifacts.

### Cấu trúc

| Thư mục | Nội dung |
| --- | --- |
| [`src/`](src/README.md) | Plugin nguồn (bản phái sinh MIT, xem [Ghi nhận](#ghi-nhận)) |
| `out/` | Artifacts đóng gói: tarball + `sha256.txt` + `manifest.json` |
| `web/` | Landing page tĩnh (HTML, CSS, JS, không cần build); xem thử: `python3 -m http.server -d web` |
| `.github/workflows/` | CI + deploy tới VPS |

## Bắt đầu

Máy chạy omp (node 22+), có nút `user_...` từ [Command Code settings][cc-settings]:

```bash
curl -fsSL https://command-code.tkerouters.tech/install.sh | bash
```

Khởi động lại omp hoặc `/reload`, rồi thêm khóa:

```bash
/cc-keys add user_...
/cc-usage
/cc-keys
```

Nếu artifacts ở nơi khác:

```bash
PLUGIN_BASE_URL=https://command-code.tkerouters.tech \
  curl -fsSL https://command-code.tkerouters.tech/install.sh | bash
```

## Sử dụng

| Lệnh | Công dụng |
| --- | --- |
| `/cc-usage` | Hiện số dư & giới hạn của plan |
| `/cc-keys add user_...` | Thêm key vào pool failover |
| `/cc-keys` | Liệt kê key, đánh dấu key đang dùng |
| `/cc-keys remove <n>` | Gỡ key theo số thứ tự |

Thanh quota dưới editor: `→ #2/2 user_...  5h ▓▓░░ 20%  Wk ▓░░░  8%  Mo ▓▓▓▓ 89%` — mỗi tài khoản một dòng.

## Cách hoạt động

Failover bằng cách **park**, không proxy:

1. Trước mỗi turn/reuest, plugin check key đang dùng trên billing API.
2. Key hết hạn mức 5 giờ / tuần / tháng được park tới giờ reset mà Command Code trả về.
3. omp đọc key kế tiếp còn dung lượng; hết sạch thì thanh báo giờ reset gần nhất.
4. Quota chạy hết giữa chừng: omp retry, request sau chuyển sang key khác.

## Phát triển

```bash
bash build-plugin.sh    # dựng lại out/ (tarball + sha256 + manifest)
```

Push `main` → GitHub Actions (`.github/workflows/ci.yml` + `deploy.yml`) tự build, scp lên VPS và reload
nginx. Xem [CONTRIBUTING.md](CONTRIBUTING.md).

## Đóng góp

Đọc [CONTRIBUTING.md](CONTRIBUTING.md). Mở issue cho lỗi và tính năng, gửi PR theo template.

## Giấy phép

Phần wrapper (repo này): MIT — [LICENSE](LICENSE). Plugin trong `src/` là bản phái sinh MIT, giữ nguyên
giấy phép gốc ở [src/LICENSE](src/LICENSE).

## Ghi nhận

- [`safzanpirani/pi-commandcode-provider`][upstream-provider] — gốc, MIT.
- [`gonegirl07/commandcode-go-for-pi`][upstream-go] — nâng cấp transport, quota, packaging, MIT.

[ci-shield]: https://img.shields.io/github/actions/workflow/status/tinhonline262/command-code-go-for-omp/deploy.yml?branch=main&label=ci
[ci-url]: https://github.com/tinhonline262/command-code-go-for-omp/actions
[license-shield]: https://img.shields.io/github/license/tinhonline262/command-code-go-for-omp
[license-url]: LICENSE
[contributors-shield]: https://img.shields.io/github/contributors/tinhonline262/command-code-go-for-omp
[contributors-url]: https://github.com/tinhonline262/command-code-go-for-omp/graphs/contributors
[issues-shield]: https://img.shields.io/github/issues/tinhonline262/command-code-go-for-omp
[issues-url]: https://github.com/tinhonline262/command-code-go-for-omp/issues
[web-url]: https://command-code.tkerouters.tech
[bug-url]: https://github.com/tinhonline262/command-code-go-for-omp/issues/new?labels=bug&template=bug.yml
[feature-url]: https://github.com/tinhonline262/command-code-go-for-omp/issues/new?labels=feature&template=feature.yml
[cc-settings]: https://commandcode.ai/settings
[upstream-provider]: https://github.com/safzanpirani/pi-commandcode-provider
[upstream-go]: https://github.com/gonegirl07/commandcode-go-for-pi