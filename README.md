# Trạm Muse Router

Trạm điều phối nhiều tài khoản Muse của riêng bạn, chạy trên máy của bạn:
giữ các tài khoản sống bằng đường VPN ổn định, chia việc tự động đúng tài
khoản, tạo ảnh/video hàng loạt, tự đăng nhập lại khi hết phiên
(cookie/one-tap; tài khoản chỉ nhận mã email thì cần bạn cấp mã).

> Repo này KHÔNG chứa tài khoản, cookie, mật khẩu, token hay khóa nào.
> Bạn tự thêm tài khoản của chính mình sau khi cài.

## Chức năng

- Quản lý pool nhiều tài khoản Muse, ghim đúng tài khoản cho từng việc.
- API tương thích OpenAI (`/v1`) cho chat / ảnh / video.
- Render hàng loạt (batch), theo dõi tác vụ và thống kê vận hành.
- Tuyến proxy/VPN cố định cho từng tài khoản, kiểm tra đường ra.
- Tự đăng nhập lại khi hết phiên bằng cookie/one-tap.
- Bảng điều khiển web chạy tại `http://127.0.0.1:18610`.

## Cần chuẩn bị

- Windows 10/11 hoặc Linux, RAM 4 GB trở lên (8 GB thoải mái).
- **Node.js 26 trở lên**: https://nodejs.org
- Tài khoản Muse của chính bạn (mỗi tài khoản một email riêng).
- VPN ổn định nếu vùng của bạn bị chặn Muse (ví dụ Proton VPN:
  https://protonvpn.com). Bật VPN **trước khi** đăng nhập Muse và giữ
  suốt quá trình dùng; múi giờ trình duyệt nên khớp vùng VPN.

## Cài đặt 1 chạm (dễ nhất, tự làm được)

1. Bấm nút **Code** màu xanh ở đầu trang này → **Download ZIP**.
2. Giải nén file vừa tải, mở thư mục vừa giải nén.
3. **Windows:** bấm đúp file **`CAI-1-CHAM.bat`**.
   **Linux/macOS:** chạy file **`cai-1-cham.sh`**.
4. Trình cài tự kiểm tra Node.js, tự cài thư viện, tự mở trạm và
   mở bảng điều khiển tại `http://127.0.0.1:18610`. Thiếu Node.js
   hoặc lỗi mạng, nó báo rõ nguyên nhân và cách xử lý.
5. Thêm tài khoản của chính bạn theo hướng dẫn ngay trên màn hình
   trình cài (bật VPN trước, mỗi tài khoản một profile Chrome riêng,
   nạp cookie trong bảng trạm, bấm **Test cookie** hiện "ok" là xong).

Chi tiết từng bước: [`BANG-HUONG-DAN-CAI-MUSE-ROUTER.md`](BANG-HUONG-DAN-CAI-MUSE-ROUTER.md),
[`README-CAI-DAT.md`](README-CAI-DAT.md) và
[`CAI-DAT-CHO-MUSE.md`](CAI-DAT-CHO-MUSE.md).

Tóm tắt bằng tay:

```bash
npm install
npm run build
npm start
# Mở http://127.0.0.1:18610
```

Windows có sẵn `cai-dat.bat` / `chay-tram.bat`,
Linux/macOS có `cai-dat.sh` / `chay-tram.sh`.

Sau khi trạm chạy, đăng nhập muse.ai bằng tài khoản của bạn trong Chrome
(đã bật VPN, mỗi tài khoản một profile riêng), rồi vào mục Tài khoản trong
trạm để nạp cookie và bấm **Test cookie** — hiện "ok" là xong.

## Luật an toàn

- Chỉ chạy trạm trên máy của bạn (`127.0.0.1`), đừng mở cổng ra internet
  công cộng.
- **Không chia sẻ thư mục `storage/`** — trong đó có cookie đăng nhập của
  bạn. Repo này đã chặn `storage/*` bằng `.gitignore`.
- Không gửi cookie / mật khẩu / token qua chat cho bất kỳ ai, kể cả AI.
- VPN giúp kết nối ổn định và giảm rủi ro gián đoạn, **không bảo đảm**
  tài khoản không bao giờ bị khóa; vẫn phải tuân thủ điều khoản nền tảng.
- Tự đăng nhập lại hoạt động bằng cookie/one-tap; tài khoản chỉ đăng nhập
  bằng mã email sẽ cần bạn lấy mã khi hết phiên.

## Gỡ cài

Tắt trạm, xóa thư mục đã tải về. Xóa luôn `storage/` nếu muốn xóa sạch
cookie/tài khoản đã nạp.
