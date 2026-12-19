# Bảng hướng dẫn cài Muse Router — dành cho Muse mới

> Người dùng chỉ cần gửi file này cùng gói `muse-router-chia-se.zip` cho Muse của họ và nói: **"Cài Muse Router cho tôi theo bảng hướng dẫn này."**
> Muse mới đọc bảng này và tự làm từng bước, chỉ hỏi người dùng khi thật sự cần xác nhận/xác minh.

## 1. Cần chuẩn bị trước khi cài

| Hạng mục | Yêu cầu | Muse tự kiểm tra bằng cách nào | Nếu thiếu thì làm gì |
|---|---|---|---|
| Máy tính | Windows 10/11 hoặc Linux, RAM 4 GB trở lên (8 GB thoải mái) | Hỏi hệ điều hành nếu không tự biết | Máy yếu vẫn cài được, chạy ít tài khoản |
| Node.js | Bản 26 trở lên | Chạy `node -v` | Hướng dẫn người dùng cài từ https://nodejs.org (bản LTS mới nhất), không tải file lạ |
| Tài khoản Muse | Tài khoản của chính người dùng, mỗi tài khoản một email riêng | Hỏi người dùng đã có tài khoản chưa | Người dùng tự tạo/đăng nhập, Muse không hỏi mật khẩu qua chat |
| VPN (nếu vùng bị chặn) | VPN ổn định, ví dụ Proton VPN https://protonvpn.com | Hỏi người dùng có vào được muse.ai không | Bật VPN trước khi đăng nhập Muse, giữ suốt quá trình dùng; múi giờ trình duyệt khớp vùng VPN |
| Gói cài | File `muse-router-chia-se.zip` | Kiểm tra file có trong máy | Xin người dùng gửi lại link/file gói |

## 2. Các bước cài đặt (Muse tự làm)

| Bước | Việc Muse làm | Lệnh / thao tác | Dấu hiệu đạt |
|---|---|---|---|
| 1 | Kiểm tra Node.js | `node -v` | Hiện số phiên bản từ 26 trở lên |
| 2 | Giải nén gói vào thư mục riêng, không ghi đè thư mục đang có dữ liệu | Ví dụ `C:\tram-muse` (Windows) hoặc `~/tram-muse` (Linux/macOS) | Thấy các file `package.json`, `README-CAI-DAT.md`, `CAI-DAT-CHO-MUSE.md` |
| 3 | Cài thư viện | Mở terminal tại thư mục đó, chạy `npm install` (hoặc bấm đúp `cai-dat.bat` trên Windows, `bash cai-dat.sh` trên Linux/macOS) | Chạy xong không báo lỗi đỏ |
| 4 | Biên dịch | `npm run build` | Chạy xong không báo lỗi |
| 5 | Chạy trạm | `npm start` (hoặc `chay-tram.bat` / `bash chay-tram.sh`) | Terminal báo trạm đang chạy |
| 6 | Kiểm tra trạm mở được | Mở trình duyệt vào http://127.0.0.1:18610 | Thấy giao diện Trạm Muse |
| 7 | Báo người dùng | Gửi địa chỉ http://127.0.0.1:18610 và hướng dẫn bước thêm tài khoản ở mục 3 | Người dùng mở được giao diện |

## 3. Thêm tài khoản đầu tiên (người dùng tự đăng nhập, Muse hướng dẫn)

| Bước | Ai làm | Thao tác | Lưu ý |
|---|---|---|---|
| 1 | Người dùng | Bật VPN (nếu cần), đăng nhập muse.ai bằng tài khoản của mình trong Chrome | Mỗi tài khoản một profile Chrome riêng |
| 2 | Người dùng | Trong trạm vào mục Tài khoản → Thêm tài khoản, làm theo hướng dẫn nạp cookie trên màn hình (tiện ích Cookie Editor, xuất Header String) | Cookie chỉ nạp ngay trên máy của người dùng, không gửi qua chat |
| 3 | Muse + người dùng | Bấm Test cookie trong trạm | Hiện "ok" là tài khoản đã vào trạm |
| 4 | Lặp lại | Thêm các tài khoản còn lại, mỗi tài khoản một profile Chrome riêng | Tài khoản chỉ đăng nhập bằng mã email sẽ cần người dùng lấy mã khi hết phiên |

## 4. Kiểm tra sau khi cài xong

| Hạng mục kiểm tra | Cách kiểm tra | Đạt khi |
|---|---|---|
| Trạm chạy | Mở http://127.0.0.1:18610 | Giao diện hiện, không lỗi |
| Tài khoản sống | Bấm Test cookie / xem trạng thái tài khoản | Hiện "ok" |
| Tạo thử | Gửi một yêu cầu chat/ảnh thử qua trạm | Có kết quả trả về, đúng tài khoản đã ghim |
| An toàn | Xem thư mục `storage/` | Chỉ nằm trên máy người dùng, không chia sẻ |

## 5. Lỗi thường gặp và cách xử lý

| Lỗi | Nguyên nhân hay gặp | Cách xử lý |
|---|---|---|
| `node` không nhận lệnh / phiên bản thấp | Chưa cài Node.js hoặc bản cũ | Cài Node.js 26+ từ https://nodejs.org rồi mở lại terminal |
| `npm install` báo lỗi mạng | Mạng/VPN chập chờn | Kiểm tra mạng, chạy lại `npm install` |
| Mở 127.0.0.1:18610 không được | Trạm chưa chạy hoặc cổng bị chiếm | Chạy lại `npm start`, xem terminal báo lỗi gì; nếu cổng bận thì đổi cổng trong `.env` (sao chép từ `.env.example`) |
| Test cookie không "ok" | Cookie hết phiên hoặc nạp nhầm tài khoản/profile | Đăng nhập lại muse.ai đúng profile, nạp lại cookie, test lại |
| Muse báo bị chặn vùng | Chưa bật VPN hoặc múi giờ trình duyệt lệch vùng VPN | Bật VPN ổn định trước khi đăng nhập, chỉnh múi giờ trình duyệt khớp vùng VPN |
| Hết phiên đăng nhập | Cookie hết hạn | Trạm tự đăng nhập lại bằng cookie/one-tap; tài khoản mã email thì người dùng cấp mã khi được hỏi |

## 6. Luật an toàn bắt buộc

| Điều | Lý do |
|---|---|
| Chỉ chạy trạm trên máy của người dùng (127.0.0.1), không mở cổng ra internet công cộng | Tránh người lạ dùng trạm/tài khoản |
| Không hỏi/gửi mật khẩu, cookie, token qua chat | Đó là chìa khóa tài khoản |
| Không chia sẻ thư mục `storage/` | Trong đó có cookie đăng nhập |
| Bật VPN trước khi dùng Muse và giữ suốt quá trình (nếu vùng bị chặn) | Giảm rủi ro gián đoạn/khóa do lộ vùng |
| VPN không bảo đảm tài khoản không bao giờ bị khóa | Vẫn phải tuân thủ điều khoản của nền tảng |

## 7. Câu lệnh mẫu người dùng gửi cho Muse của họ

```text
Cài Muse Router cho tôi theo bảng hướng dẫn đính kèm.
Gói cài là file muse-router-chia-se.zip.
Bạn tự làm mọi bước làm được, chỉ hỏi tôi khi cần xác nhận hoặc mã xác minh.
Cài xong mở http://127.0.0.1:18610 kiểm tra rồi báo tôi.
Không hỏi mật khẩu/cookie của tôi qua chat.
```

## 8. Gỡ cài (khi không dùng nữa)

| Bước | Thao tác |
|---|---|
| 1 | Tắt trạm (đóng terminal đang chạy `npm start`) |
| 2 | Xóa thư mục đã giải nén |
| 3 | Xóa luôn thư mục `storage/` nếu muốn xóa sạch cookie/tài khoản đã nạp |
