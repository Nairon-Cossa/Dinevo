@echo off
cd /d "%~dp0"
where node >nul 2>&1 || (echo Install Node.js 22.13 or newer first. & pause & exit /b 1)
call npm run setup -- --demo
if errorlevel 1 (pause & exit /b 1)
start "Dinevo" http://localhost:3000
call npm start
pause
