@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [운영자 전용] 디버그 검증 완료된 모드팩을 운영 서버(GitHub)에 반영합니다...
node tools\publish-to-prod.js %*
pause
