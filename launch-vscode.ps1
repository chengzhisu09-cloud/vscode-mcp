# launch-vscode.ps1 - start VS Code from a DSH shell with ELECTRON_RUN_AS_NODE stripped.
# Why: DSH itself is Electron and exports ELECTRON_RUN_AS_NODE=1 to children;
#      Code.exe then runs as plain node, exits with code 9 and never shows a window.
param(
  [string]$Path = '.',
  [switch]$NoWait
)
$exe = Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\Code.exe'
if (-not (Test-Path $exe)) { throw "Code.exe not found: $exe" }

Get-Process Code -ErrorAction SilentlyContinue | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
Start-Sleep -Seconds 3
Get-Process Code -ErrorAction SilentlyContinue | ForEach-Object { try { $_.Kill() } catch {} }
Start-Sleep -Seconds 3

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.Arguments = '"' + $Path + '"'
$psi.UseShellExecute = $false
$envs = [Environment]::GetEnvironmentVariables()
foreach ($k in $envs.Keys) {
  if ($k -ieq 'ELECTRON_RUN_AS_NODE') { continue }
  try { $psi.EnvironmentVariables[$k] = [string]$envs[$k] } catch {}
}
$p = [System.Diagnostics.Process]::Start($psi)
Write-Host "[launch-vscode] pid=$($p.Id) path=$Path (ELECTRON_RUN_AS_NODE stripped)"
if (-not $NoWait) {
  Start-Sleep -Seconds 18
  $w = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
  if ($w -and $w.MainWindowTitle) { Write-Host "[launch-vscode] window: $($w.MainWindowTitle)" }
  $cfg = Join-Path $Path '.vscode-mcp.json'
  if (Test-Path $cfg) {
    $j = Get-Content $cfg -Raw | ConvertFrom-Json
    Write-Host "[launch-vscode] bridge port=$($j.port) version=$($j.version)"
  }
}
