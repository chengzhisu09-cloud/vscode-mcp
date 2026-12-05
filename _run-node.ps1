# _run-node.ps1 - run a .mjs/.js with Electron acting as node (no standalone node.exe on this box).
# Usage: powershell -ExecutionPolicy Bypass -File _run-node.ps1 <script> [args...]
# Notes:
#  - GUI-subsystem electron.exe detaches from the console, so plain `&` loses stdout and exit code.
#    We therefore go through cmd.exe redirection into temp files, which works for GUI children.
#  - ASCII only: PowerShell 5.1 reads .ps1 as ANSI and would mangle non-ASCII comments.
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Script,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
$ErrorActionPreference = 'Continue'
$exe = $env:ELECTRON_PATH
if (-not $exe) { $exe = Join-Path $env:USERPROFILE '.dsh\electron\electron.exe' }
if (-not (Test-Path $exe)) { Write-Host "[_run-node] electron not found: $exe"; exit 2 }
$env:ELECTRON_RUN_AS_NODE = '1'

$argLine = '"' + $exe + '" "' + $Script + '"'
foreach ($a in $Rest) { $argLine += ' "' + $a + '"' }

$out = [System.IO.Path]::Combine($env:TEMP, 'run-node-out.txt')
$code = [System.IO.Path]::Combine($env:TEMP, 'run-node-code.txt')
Remove-Item $out, $code -ErrorAction SilentlyContinue
cmd /c "$argLine > `"$out`" 2>&1 & echo %ERRORLEVEL% > `"$code`""

$text = ''
if (Test-Path $out) { $text = [System.IO.File]::ReadAllText($out) }
$ec = -1
if (Test-Path $code) {
  $s = ([System.IO.File]::ReadAllText($code)).Trim()
  if ($s -ne '' -and $s -match '^-?\d+$') { $ec = [int]$s }
}
Write-Output $text
Write-Host "[_run-node] exit=$ec"
exit 0
