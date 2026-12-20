@echo off
rem Send new receipt files to R2 inbox/. Files go: folder -> outbox -> (upload) -> sent
cd /d "%~dp0"
set "PATH=%PATH%;%LOCALAPPDATA%\Microsoft\WinGet\Links"
set /p SRC=<"%~dp0sync-folder.txt"
set FILTER=--include "*.{jpg,jpeg,JPG,JPEG,png,PNG,webp,WEBP,docx,DOCX}" --max-depth 1
set LOG=--log-file "%~dp0sync.log" --log-level INFO
rem 1) Files older than 1 minute (finished saving) move to outbox
rclone move "%SRC%" "%SRC%\outbox" %FILTER% --min-age 1m %LOG%
rem 2) Upload outbox. Only after success, move them to sent (failed ones stay and are retried)
rclone copy "%SRC%\outbox" receipt-r2:receipt-files/inbox %FILTER% %LOG%
if errorlevel 1 exit /b 1
rclone move "%SRC%\outbox" "%SRC%\sent" %FILTER% %LOG%
