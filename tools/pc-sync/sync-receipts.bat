@echo off
rem Send NEW files from the ScanSnap folder to R2 inbox/ (copy only: nothing is moved or deleted locally).
rem A record of sent files is kept in R2 "uploaded/", so each file is sent once.
cd /d "%~dp0"
set "PATH=%PATH%;%LOCALAPPDATA%\Microsoft\WinGet\Links"
set /p SRC=<"%~dp0sync-folder.txt"
set /p SINCE=<"%~dp0sync-since.txt"
set LOG=--log-file "%~dp0sync.log" --log-level INFO
rem 1) List the files to send: saved after SINCE, finished saving (older than 1 minute), not yet sent
rclone lsf "%SRC%" --files-only --max-depth 1 --include "*.{jpg,jpeg,JPG,JPEG,png,PNG,webp,WEBP,docx,DOCX}" --max-age "%SINCE%" --min-age 1m > "%~dp0list.txt"
for %%A in ("%~dp0list.txt") do if %%~zA==0 exit /b 0
rem 2) Send them to inbox/ (skipping any already in uploaded/), then record them in uploaded/
rclone copy "%SRC%" receipt-r2:receipt-files/inbox --files-from-raw "%~dp0list.txt" --compare-dest receipt-r2:receipt-files/uploaded %LOG%
if errorlevel 1 exit /b 1
rclone copy "%SRC%" receipt-r2:receipt-files/uploaded --files-from-raw "%~dp0list.txt" %LOG%
