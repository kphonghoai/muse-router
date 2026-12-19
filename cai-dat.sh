#!/bin/bash
set -e
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Chua co Node.js: https://nodejs.org"; exit 1; }
npm install
npm run build
echo "Cai xong. Chay: bash chay-tram.sh roi mo http://127.0.0.1:18610"
