#!/bin/bash
# Cai 1 cham Tram Muse Router (Linux/macOS): bam chay file nay la xong.
cd "$(dirname "$0")" || exit 1

echo "==============================================="
echo "  CAI TRAM MUSE ROUTER - 1 CHAM"
echo "==============================================="

# Buoc 1: kiem tra Node.js 26+
if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[LOI] May chua co Node.js."
  echo "Hay tai Node.js ban 26 tro len tai: https://nodejs.org/en/download"
  echo "Cai xong, bam chay lai file nay."
  command -v xdg-open >/dev/null 2>&1 && xdg-open "https://nodejs.org/en/download" >/dev/null 2>&1
  command -v open >/dev/null 2>&1 && open "https://nodejs.org/en/download" >/dev/null 2>&1
  exit 1
fi
NODE_VER="$(node -v)"
NODE_MAJOR="$(echo "$NODE_VER" | sed 's/^v//' | cut -d. -f1)"
echo "[1/4] Node.js $NODE_VER"
if [ "$NODE_MAJOR" -lt 26 ]; then
  echo ""
  echo "[LOI] Node.js qua cu (can ban 26 tro len, may dang co $NODE_VER)."
  echo "Hay tai ban moi tai: https://nodejs.org/en/download"
  echo "Cai xong, bam chay lai file nay."
  exit 1
fi

# Buoc 2: cai thu vien
echo "[2/4] Dang cai thu vien (lan dau hoi lau, cu de yen)..."
if ! npm install --no-audit --no-fund; then
  echo ""
  echo "[LOI] Cai thu vien khong duoc. Thuong do mang cham/mat mang."
  echo "Kiem tra mang roi bam chay lai file nay."
  exit 1
fi

# Buoc 3: bien dich
echo "[3/4] Dang chuan bi tram..."
if ! npm run build; then
  echo ""
  echo "[LOI] Chuan bi tram khong duoc. Hay chup man hinh loi nay gui nguoi ho tro."
  exit 1
fi

# Buoc 4: chay tram + mo bang dieu khien
echo "[4/4] Dang mo tram..."
if curl -s -m 2 http://127.0.0.1:18610/health >/dev/null 2>&1; then
  echo "Tram da chay san roi."
else
  nohup npm start > tram.log 2>&1 &
  for i in $(seq 1 30); do
    sleep 1
    if curl -s -m 2 http://127.0.0.1:18610/health >/dev/null 2>&1; then break; fi
    if [ "$i" = "30" ]; then
      echo ""
      echo "[LOI] Tram chua len duoc sau 30 giay. Xem file tram.log canh file nay,"
      echo "hoac chup man hinh gui nguoi ho tro."
      exit 1
    fi
  done
fi

echo ""
echo "==============================================="
echo "  XONG! Tram dang chay tai http://127.0.0.1:18610"
echo "==============================================="
echo "Buoc tiep theo (tu lam, khong ai lam ho duoc):"
echo "1. Bat VPN (neu vung cua ban bi chan Muse) truoc khi dang nhap."
echo "2. Dang nhap muse.ai bang tai khoan cua chinh ban trong Chrome,"
echo "   moi tai khoan mot profile Chrome rieng."
echo "3. Trong bang tram, vao muc Tai khoan de nap cookie, bam Test cookie"
echo "   hien 'ok' la xong. Khong gui cookie/mat khau cho bat ky ai."
echo ""
command -v xdg-open >/dev/null 2>&1 && xdg-open "http://127.0.0.1:18610" >/dev/null 2>&1
command -v open >/dev/null 2>&1 && open "http://127.0.0.1:18610" >/dev/null 2>&1
echo "Bang tram da mo trong trinh duyet. De tat tram: dong cua so nay roi"
echo "tat tien trinh node, hoac khoi dong lai may."
