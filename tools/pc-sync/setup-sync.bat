@echo off
rem ============================================================
rem  Receipt app: set up automatic upload from a PC folder to R2
rem  Run once. Keys are typed here and saved only in rclone's config.
rem ============================================================
cd /d "%~dp0"
where rclone >nul 2>&1
if errorlevel 1 (
  echo rclone is not installed. Run this first, then open a NEW window and run this file again:
  echo     winget install Rclone.Rclone
  pause
  exit /b 1
)
echo.
echo [1/3] R2 API token
set /p KEYID=Access Key ID: 
set /p SECRET=Secret Access Key: 
rclone config create receipt-r2 s3 provider=Cloudflare access_key_id=%KEYID% secret_access_key=%SECRET% endpoint=https://cf7ce20528b0871dc160e0b048e88bb9.r2.cloudflarestorage.com acl=private no_check_bucket=true >nul
set KEYID=
set SECRET=
rclone lsf receipt-r2:receipt-files --max-depth 1 >nul 2>&1
if errorlevel 1 (
  echo Could not connect to R2. Check the keys and run this file again.
  pause
  exit /b 1
)
echo     OK: connected to R2.
echo.
echo [2/3] The folder where ScanSnap saves receipts (example: C:\Users\you\Documents\ScanSnap)
set /p SRC=Folder: 
if not exist "%SRC%\" (
  echo Folder not found: %SRC%
  pause
  exit /b 1
)
> "%~dp0sync-folder.txt" echo %SRC%
echo.
echo [3/3] Run every 10 minutes in the background
schtasks /create /tn "ReceiptSync" /tr "wscript.exe \"%~dp0sync-hidden.vbs\"" /sc minute /mo 10 /f >nul
if errorlevel 1 (
  echo Could not register the scheduled task.
  pause
  exit /b 1
)
call "%~dp0sync-receipts.bat"
echo.
echo Done. New receipts in the folder are sent every 10 minutes.
echo Sent files are moved to the "sent" folder inside it. Log: sync.log
pause
