@echo off
rem Stop the automatic upload (removes the scheduled task). Files are not deleted.
schtasks /delete /tn "ReceiptSync" /f
pause
