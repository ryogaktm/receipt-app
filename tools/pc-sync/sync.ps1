# Send NEW receipt files from the ScanSnap folder to R2 inbox/ (copy only; nothing is moved or deleted).
# Uses the Cloudflare login made by "wrangler login" (no keys stored here).
$ErrorActionPreference = 'Continue'
$dir   = $PSScriptRoot
$log   = Join-Path $dir 'sync.log'
$src   = (Get-Content (Join-Path $dir 'sync-folder.txt') -Encoding UTF8 -TotalCount 1).Trim()
$since = [datetime](Get-Content (Join-Path $dir 'sync-since.txt') -TotalCount 1)
$sentFile = Join-Path $dir 'sent-list.txt'
$sent = @{}
if (Test-Path $sentFile) { Get-Content $sentFile -Encoding UTF8 | ForEach-Object { $sent[$_] = 1 } }

$types = @{ '.jpg'='image/jpeg'; '.jpeg'='image/jpeg'; '.png'='image/png'; '.webp'='image/webp';
            '.docx'='application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
$limit = (Get-Date).AddMinutes(-1)   # wait until the scanner has finished writing
# Receipts only: date-named scans (20261010.jpg, 20261010_003.jpg, 20261114.docx) or names with "ryoshu" (receipt).
# Titled documents (medicine sheets, reports, etc.) are skipped.
$namePattern = '^\d{8}(_\d{3})?(_\u9818\u53CE(_\d{3})?)?\.[a-z]+$'
$files = Get-ChildItem -LiteralPath $src -File | Where-Object {
  $types.ContainsKey($_.Extension.ToLower()) -and $_.Name -match $namePattern -and $_.LastWriteTime -gt $since -and
  $_.LastWriteTime -lt $limit -and -not $sent.ContainsKey($_.Name) } | Sort-Object LastWriteTime
if (-not $files) { exit 0 }

$env:CLOUDFLARE_ACCOUNT_ID = 'cf7ce20528b0871dc160e0b048e88bb9'
$env:WRANGLER_SEND_METRICS = 'false'
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$wrangler = Join-Path $env:APPDATA 'npm\node_modules\wrangler\bin\wrangler.js'

foreach ($f in $files) {
  $type = $types[$f.Extension.ToLower()]
  $out = & $node $wrangler r2 object put "receipt-files/inbox/$($f.Name)" --file "$($f.FullName)" --content-type $type --remote 2>&1
  $ok = ($LASTEXITCODE -eq 0)
  Add-Content $log ("{0} {1} {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $(if ($ok) {'OK  '} else {'FAIL'}), $f.Name) -Encoding UTF8
  if (-not $ok) { Add-Content $log ($out | Out-String) -Encoding UTF8; exit 1 }
  Add-Content $sentFile $f.Name -Encoding UTF8
}
