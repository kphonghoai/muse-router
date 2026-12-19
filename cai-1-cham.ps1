# Cài 1 chạm Trạm Muse Router (Windows): bấm đúp CAI-1-CHAM.bat là xong.
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot

Write-Host "===============================================" -ForegroundColor Cyan
Write-Host "  CÀI TRẠM MUSE ROUTER - 1 CHẠM" -ForegroundColor Cyan
Write-Host "===============================================" -ForegroundColor Cyan

# Bước 1: kiểm tra Node.js 26+
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Host ""
    Write-Host "[LỖI] Máy chưa có Node.js." -ForegroundColor Red
    Write-Host "Hãy tải Node.js bản 26 trở lên tại: https://nodejs.org/en/download"
    Write-Host "Cài xong, bấm đúp lại file CAI-1-CHAM.bat."
    Start-Process "https://nodejs.org/en/download"
    exit 1
}
$nodeVer = (& node -v).Trim()
$nodeMajor = [int]($nodeVer.TrimStart('v').Split('.')[0])
Write-Host "[1/4] Node.js $nodeVer"
if ($nodeMajor -lt 26) {
    Write-Host ""
    Write-Host "[LỖI] Node.js quá cũ (cần bản 26 trở lên, máy đang có $nodeVer)." -ForegroundColor Red
    Write-Host "Hãy tải bản mới tại: https://nodejs.org/en/download"
    Write-Host "Cài xong, bấm đúp lại file CAI-1-CHAM.bat."
    Start-Process "https://nodejs.org/en/download"
    exit 1
}

# Bước 2: cài thư viện
Write-Host "[2/4] Đang cài thư viện (lần đầu hơi lâu, cứ để yên)..."
& npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "[LỖI] Cài thư viện không được. Thường do mạng chậm/mất mạng." -ForegroundColor Red
    Write-Host "Kiểm tra mạng rồi bấm đúp lại file CAI-1-CHAM.bat."
    exit 1
}

# Bước 3: biên dịch
Write-Host "[3/4] Đang chuẩn bị trạm..."
& npm run build
if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "[LỖI] Chuẩn bị trạm không được. Hãy chụp màn hình lỗi này gửi người hỗ trợ." -ForegroundColor Red
    exit 1
}

# Bước 4: chạy trạm + mở bảng điều khiển
Write-Host "[4/4] Đang mở trạm..."
function Test-Tram {
    try {
        $r = Invoke-WebRequest -Uri "http://127.0.0.1:18610/health" -UseBasicParsing -TimeoutSec 2
        return $r.StatusCode -eq 200
    } catch { return $false }
}
if (Test-Tram) {
    Write-Host "Trạm đã chạy sẵn rồi."
} else {
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c npm start > tram.log 2>&1" -WindowStyle Hidden
    $ok = $false
    foreach ($i in 1..30) {
        Start-Sleep -Seconds 1
        if (Test-Tram) { $ok = $true; break }
    }
    if (-not $ok) {
        Write-Host ""
        Write-Host "[LỖI] Trạm chưa lên được sau 30 giây." -ForegroundColor Red
        Write-Host "Xem file tram.log cạnh file cài, hoặc chụp màn hình gửi người hỗ trợ."
        exit 1
    }
}

Write-Host ""
Write-Host "===============================================" -ForegroundColor Green
Write-Host "  XONG! Trạm đang chạy tại http://127.0.0.1:18610" -ForegroundColor Green
Write-Host "===============================================" -ForegroundColor Green
Write-Host "Bước tiếp theo (tự làm, không ai làm hộ được):"
Write-Host "1. Bật VPN (nếu vùng của bạn bị chặn Muse) trước khi đăng nhập."
Write-Host "2. Đăng nhập muse.ai bằng tài khoản của chính bạn trong Chrome,"
Write-Host "   mỗi tài khoản một profile Chrome riêng."
Write-Host "3. Trong bảng trạm, vào mục Tài khoản để nạp cookie, bấm Test cookie"
Write-Host "   hiện 'ok' là xong. Không gửi cookie/mật khẩu cho bất kỳ ai."
Write-Host ""
Start-Process "http://127.0.0.1:18610"
Write-Host "Bảng trạm đã mở trong trình duyệt."
