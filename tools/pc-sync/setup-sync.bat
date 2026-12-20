@echo off
rem One-time setup: installs Node.js + wrangler, logs in to Cloudflare in the browser
rem (press "Allow" there; no keys to paste), then runs the sync every 10 minutes.
cd /d "%~dp0"
set "PATH=%PATH%;%ProgramFiles%\nodejs;%APPDATA%\npm"
echo.
echo [1/4] Node.js
where node >nul 2>nul
if errorlevel 1 (
  echo     Installing Node.js. If Windows asks "Allow changes?", press Yes.
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
)
where node >nul 2>nul
if errorlevel 1 ( echo Node.js could not be installed. & pause & exit /b 1 )
echo.
echo [2/4] wrangler
call npm install -g wrangler
echo.
echo [3/4] Cloudflare login: a browser page opens. Press "Allow".
call wrangler login
if errorlevel 1 ( echo Login did not finish. Run this file again. & pause & exit /b 1 )
echo.
echo [4/4] Schedule every 10 minutes
if not exist "%~dp0sync-since.txt" powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')" > "%~dp0sync-since.txt"
schtasks /create /tn "ReceiptSync" /tr "wscript.exe \"%~dp0sync-hidden.vbs\"" /sc minute /mo 10 /f
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0sync.ps1"
echo.
echo Done. New scans are copied to the app every 10 minutes. Local files are kept.
echo Log: sync.log
pause
