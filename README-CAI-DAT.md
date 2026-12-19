# Trạm Muse — bản chia sẻ

Trạm điều phối nhiều tài khoản Muse của riêng bạn: giữ các tài khoản sống bằng
đường VPN ổn định, chia việc tự động đúng tài khoản, tạo ảnh/video hàng loạt,
tự đăng nhập lại khi hết phiên (cookie/one-tap; tài khoản chỉ nhận mã email
thì cần bạn cấp mã).

> Bản chia sẻ này KHÔNG chứa tài khoản, cookie, mật khẩu, token hay khóa nào.
> Bạn tự thêm tài khoản của mình sau khi cài. Không chia sẻ thư mục `storage/`
> của bạn cho người khác — trong đó có cookie đăng nhập của bạn.

## Cần chuẩn bị

- Windows 10/11 hoặc Linux, RAM 4 GB trở lên (8 GB thoải mái).
- Node.js 26 trở lên: https://nodejs.org (chọn bản LTS mới nhất).
- Tài khoản Muse của chính bạn (mỗi tài khoản một email riêng).
- VPN ổn định nếu vùng của bạn bị chặn Muse (ví dụ Proton VPN:
  https://protonvpn.com). Bật VPN trước khi đăng nhập Muse và giữ suốt
  quá trình dùng; múi giờ trình duyệt nên khớp vùng VPN.

## Cài đặt

1. Giải nén gói này vào một thư mục, ví dụ `C:\tram-muse`.
2. Mở terminal tại thư mục đó và chạy:
   - Windows: bấm đúp `cai-dat.bat`
   - Linux/macOS: `bash cai-dat.sh`
   Script tự cài thư viện và biên dịch. Xong sẽ báo địa chỉ mở trạm.
3. Chạy trạm:
   - Windows: bấm đúp `chay-tram.bat`
   - Linux/macOS: `bash chay-tram.sh`
4. Mở trình duyệt vào http://127.0.0.1:18610

## Thêm tài khoản đầu tiên

1. Đăng nhập muse.ai bằng tài khoản của bạn trong Chrome (đã bật VPN).
2. Trong trạm, vào mục Tài khoản → Thêm tài khoản, làm theo hướng dẫn nạp
   cookie trên màn hình (dùng tiện ích Cookie Editor, xuất Header String).
3. Bấm Test cookie. Hiện "ok" là tài khoản đã vào trạm.
4. Lặp lại cho các tài khoản còn lại. Mỗi tài khoản một profile Chrome riêng.

## Cấu hình (không bắt buộc)

Sao chép `.env.example` thành `.env` và sửa nếu cần đổi cổng/thư mục lưu.
Mặc định: cổng 18610, dữ liệu trong `storage/`.

## Lưu ý an toàn

- Chỉ chạy trạm trên máy của bạn, đừng mở cổng ra internet công cộng.
- Cookie/mật khẩu là chìa khóa tài khoản: không gửi cho ai, không chụp màn
  hình phần cookie/token.
- VPN giúp kết nối ổn định và giảm rủi ro gián đoạn, không bảo đảm tài
  khoản không bao giờ bị khóa; vẫn phải tuân thủ điều khoản của nền tảng.
- Tự đăng nhập lại hoạt động bằng cookie/one-tap; tài khoản chỉ đăng nhập
  bằng mã email sẽ cần bạn lấy mã khi hết phiên.

## Gỡ cài

Tắt trạm, xóa thư mục đã giải nén. Xóa luôn `storage/` nếu muốn xóa sạch
cookie/tài khoản đã nạp.
