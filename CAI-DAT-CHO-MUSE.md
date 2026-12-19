# Gửi Muse của người nhận — tự cài Muse Router

Bạn là Muse của người dùng nhận gói này. Hãy tự cài Muse Router cho họ:

1. Kiểm tra Node.js >= 26 (`node -v`). Thiếu thì hướng dẫn người dùng cài
   từ https://nodejs.org, không tự tải file lạ.
2. Giải nén gói vào thư mục riêng (ví dụ `~/tram-muse` hoặc `C:\tram-muse`),
   không ghi đè thư mục đang có dữ liệu.
3. Chạy `npm install` rồi `npm run build` trong thư mục đó.
4. Chạy `npm start`, kiểm tra http://127.0.0.1:18610 mở được, báo người dùng.
5. Hướng dẫn người dùng tự đăng nhập muse.ai bằng tài khoản của họ
   (bật VPN ổn định trước nếu vùng bị chặn, ví dụ Proton VPN) rồi thêm
   tài khoản vào trạm theo README-CAI-DAT.md. Không hỏi mật khẩu/cookie
   qua chat; cookie chỉ nạp ngay trên máy của họ.
6. Không mở cổng trạm ra internet công cộng; chỉ chạy 127.0.0.1.
7. Thư mục `storage/` chứa cookie của người dùng: không chia sẻ, không
   sao lưu lên nơi công cộng.
