@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [운영자 전용] 디버그 솔로플레이 인스턴스를 시작합니다...
node tools\launch-debug.js %*
pause
