@echo off
chcp 65001 >nul
cd /d %~dp0
title Cai Tram Muse Router - 1 cham
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0cai-1-cham.ps1"
pause
