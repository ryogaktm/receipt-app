@echo off
rem ============================================================
rem  Receipt app: set up automatic upload from a PC folder to R2
rem  Run once. Keys are typed here and saved only in rclone's config.
rem ============================================================
cd /d "%~dp0"
set "PATH=%PATH%;%LOCALAPPDATA%\Microsoft\WinGet\Links"
where rclone >nul 2>&1
if errorlevel 1 (
  echo [0/3] Installing rclone...
  winget install -e --id Rclone.Rclone
  set "PATH=%PATH%;%LOCALAPPDATA%\Microsoft\WinGet\Links"
)
where rclone >nul 2>&1
if errorlevel 1 (
  echo rclone could not be installed. Close this window and run this file again.
  pause
  exit /b 1
)
echo.
echo [1/3] R2 API token (paste the two values, then Enter)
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
if exist "%~dp0sync-folder.txt" (
  set /p SRC=<"%~dp0sync-folder.txt"
) else (
  echo [2/3] The folder where ScanSnap saves receipts
  set /p SRC=Folder: 
)
call echo [2/3] Folder to sync: %%SRC%%
if not exist "%SRC%\" (
  echo Folder not found.
  pause
  exit /b 1
)
> "%~dp0sync-folder.txt" echo %SRC%
if not exist "%~dp0sync-since.txt" powershell -NoProfile -Command "(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')" > "%~dp0sync-since.txt"
set /p SINCE=<"%~dp0sync-since.txt"
echo     Only files saved after %SINCE% are sent. Existing files are not sent.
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
echo Files in the folder are only copied, never moved or deleted. Log: sync.log
pause
