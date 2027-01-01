<#
  Starts the local AI Gateway in the background (used by the logon task and for manual starts).
  Does nothing if this Gateway is already running. Never prints credentials.
#>
param(
  [string]$Config = 'config\gateway.local.json',
  [int]$TimeoutSeconds = 60
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$local = Join-Path $root '.local'
New-Item -ItemType Directory -Force -Path $local | Out-Null
$log = Join-Path $local 'autostart.log'
function Write-Log([string]$message) { Add-Content -LiteralPath $log -Value ("{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $message) }

try {
  $configPath = Join-Path $root $Config
  if (-not (Test-Path -LiteralPath $configPath)) { throw "Config not found: $Config" }
  $port = (Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).port
  if (-not $port) { $port = 4317 }
  $main = Join-Path $root 'dist\src\main.js'
  # The configured port is the signal: another copy elsewhere on the machine uses its own port and data.
  $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    Write-Log "Port $port already in use by PID $($listener.OwningProcess); nothing to do."
    Write-Output "AI Gateway (or another program) is already listening on 127.0.0.1:$port."
    return
  }
  if (-not (Test-Path -LiteralPath $main) -or -not (Test-Path -LiteralPath (Join-Path $root 'portal-dist\index.html'))) {
    Write-Log 'Build output missing; running npm run build.'
    # Windows PowerShell 5.1 turns redirected native stderr (npm or Vite warnings) into error records,
    # which 'Stop' would throw on even when the build succeeds; the exit code is the real signal.
    $ErrorActionPreference = 'Continue'
    & npm.cmd run build *> (Join-Path $local 'autostart-build.log')
    $buildExit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($buildExit -ne 0) { throw 'npm run build failed; see .local\autostart-build.log' }
  }
  # Locks written by older versions have no PID and cannot be reclaimed automatically. No Gateway is
  # running at this point, so an empty lock is stale. Locks with a PID are reclaimed by the Gateway.
  $realLock = Join-Path $local 'real.lock'
  if ((Test-Path -LiteralPath $realLock) -and (Get-Item -LiteralPath $realLock).Length -eq 0) { Remove-Item -LiteralPath $realLock; Write-Log 'Removed stale empty real-call lock.' }

  foreach ($name in 'gateway.out.log', 'gateway.err.log') {
    $file = Join-Path $local $name
    if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).Length -gt 0) { Move-Item -LiteralPath $file -Destination "$file.1" -Force }
  }
  $env:GATEWAY_CONFIG = $Config
  $env:ALLOW_REAL_UPSTREAM = '1'
  $env:NODE_ENV = 'development'
  $node = (Get-Command node -ErrorAction Stop).Source
  $proc = Start-Process -FilePath $node -ArgumentList 'dist\src\main.js' -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $local 'gateway.out.log') -RedirectStandardError (Join-Path $local 'gateway.err.log') -PassThru
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if ($proc.HasExited) { throw "Gateway exited during startup (code $($proc.ExitCode)); see .local\gateway.err.log" }
    $ready = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Where-Object OwningProcess -eq $proc.Id
    if ($ready) {
      Write-Log "Started PID $($proc.Id) on 127.0.0.1:$port."
      Write-Output "AI Gateway started (PID $($proc.Id)) on http://127.0.0.1:$port/portal/"
      return
    }
  }
  throw "Gateway did not listen on 127.0.0.1:$port within $TimeoutSeconds s"
} catch {
  Write-Log "FAILED: $($_.Exception.Message)"
  Write-Error "AI Gateway start failed: $($_.Exception.Message)" -ErrorAction Continue
  exit 1
}
