@echo off
cd /d %~dp0
where node >nul 2>nul || (echo Chua co Node.js. Tai tai https://nodejs.org roi chay lai. & pause & exit /b 1)
call npm install || (echo Cai thu vien loi. & pause & exit /b 1)
call npm run build || (echo Bien dich loi. & pause & exit /b 1)
echo Cai xong. Bam dup chay-tram.bat roi mo http://127.0.0.1:18610
pause
