<#
.SYNOPSIS
  One-step setup of the local AI Gateway on this Windows machine.

.DESCRIPTION
  1. Checks Node.js 24+.
  2. Installs dependencies (npm ci) and builds.
  3. Creates config\gateway.local.json if it does not exist (never overwrites it):
     - Azure mode with no subscriptions or models; the Portal asks you to sign in to your Azure
       account and pick subscriptions, then add deployments (nothing to type here).
     - Or mock mode with -Mock (no Azure, no cost) to try the app.
  4. Registers the per-user "start at Windows sign-in" task (skip with -NoAutostart).
  5. Starts the Gateway in the background (skip with -NoStart) and copies the local
     Portal key to the clipboard.
  Creates no Azure resources and makes no model calls. Safe to run again to update.

.EXAMPLE
  .\scripts\install.ps1
.EXAMPLE
  .\scripts\install.ps1 -Mock
#>
param(
  [string]$TenantId,
  [string]$SubscriptionId,
  [switch]$Mock,
  [int]$Port = 4317,
  [switch]$NoAutostart,
  [switch]$NoStart,
  [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
function Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }
function Fail([string]$text) { Write-Host "ERROR: $text" -ForegroundColor Red; exit 1 }
$guid = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

Step 'Checking prerequisites'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail 'Node.js 24 or later is required. Install it with: winget install OpenJS.NodeJS.LTS  (then open a new PowerShell window)' }
$major = [int]((& node --version).TrimStart('v').Split('.')[0])
if ($major -lt 24) { Fail "Node.js $(& node --version) is too old; 24 or later is required (winget upgrade OpenJS.NodeJS.LTS)." }
Write-Host "    Node.js $(& node --version)"

Step 'Installing dependencies (npm ci)'
& npm.cmd ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Fail 'npm ci failed.' }
Step 'Building'
& npm.cmd run build
if ($LASTEXITCODE -ne 0) { Fail 'npm run build failed.' }

$configPath = Join-Path $root 'config\gateway.local.json'
if (Test-Path -LiteralPath $configPath) {
  Step 'Keeping existing config\gateway.local.json'
} else {
  Step 'Creating config\gateway.local.json'
  if ($Mock) {
    $json = (Get-Content -LiteralPath (Join-Path $root 'config\gateway.example.json') -Raw) -replace '"port":\s*\d+', "`"port`": $Port"
  } else {
    # Nothing to fill in: subscriptions are added in the Portal by signing in to an Azure account.
    # -TenantId/-SubscriptionId are optional, for a default subscription that uses the local Azure CLI login.
    $ids = ''
    if ($TenantId -or $SubscriptionId) {
      if ($TenantId -notmatch $guid -or $SubscriptionId -notmatch $guid) { Fail '-TenantId and -SubscriptionId must both be GUIDs.' }
      $ids = "`n  `"tenantId`": `"$TenantId`",`n  `"subscriptionId`": `"$SubscriptionId`","
    }
    $json = "{`n  `"mode`": `"azure`",`n  `"port`": $Port,`n  `"timeoutMs`": 120000,$ids`n  `"models`": []`n}`n"
  }
  # UTF-8 without BOM: Node's JSON parser rejects a BOM.
  [IO.File]::WriteAllText($configPath, $json, (New-Object Text.UTF8Encoding $false))
  Write-Host "    Written. This file is private and git-ignored."
}

if (-not $NoAutostart) {
  Step 'Registering start at Windows sign-in'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\autostart.ps1') install
  if ($LASTEXITCODE -ne 0) { Fail 'Could not register the logon task.' }
}

if (-not $NoStart) {
  Step 'Starting the Gateway'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\start-gateway.ps1')
  if ($LASTEXITCODE -ne 0) { Fail 'The Gateway did not start; see .local\autostart.log and .local\gateway.err.log.' }
  $port = (Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).port
  # The key is created on first start and protected with Windows DPAPI; it is copied, never printed.
  $key = (& node (Join-Path $root 'dist\src\credential.js')).Trim()
  # The clipboard can be briefly locked by another app or unavailable in a non-interactive session.
  $copied = $false
  for ($i = 0; $i -lt 5 -and -not $copied; $i++) {
    try { Set-Clipboard -Value $key -ErrorAction Stop; $copied = $true } catch { Start-Sleep -Milliseconds 300 }
  }
  Remove-Variable key
  Write-Host ''
  Write-Host "AI Gateway is running: http://127.0.0.1:$port/portal/" -ForegroundColor Green
  if ($copied) { Write-Host '  The local Portal key is on your clipboard; paste it on the sign-in page.' }
  else { Write-Host '  Could not use the clipboard. Copy the Portal key with: npm run --silent credential | Set-Clipboard' -ForegroundColor Yellow }
  if ($copied) { Write-Host '  Copy it again any time with: npm run --silent credential | Set-Clipboard' }
  if (-not $Mock) {
    Write-Host '  Next: the Portal asks you to sign in to Azure and choose subscriptions.'
  }
  if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$port/portal/" }
}
