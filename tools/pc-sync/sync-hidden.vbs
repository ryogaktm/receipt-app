' Run sync-receipts.bat without a window (used by the scheduled task)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.Run "cmd /c """ & fso.GetParentFolderName(WScript.ScriptFullName) & "\sync-receipts.bat""", 0, True
