<#
.SYNOPSIS
  One-step setup of the local AI Gateway on this Windows machine.

.DESCRIPTION
  1. Checks Node.js 24+ (and warns if Azure CLI is missing).
  2. Installs dependencies (npm ci) and builds.
  3. Creates config\gateway.local.json if it does not exist (never overwrites it):
     - Azure mode for the given tenant and subscription, starting with no models;
       add deployments later in the Portal (Resource inventory page -> "Add to Gateway").
     - Or mock mode with -Mock (no Azure, no cost) to try the app.
  4. Registers the per-user "start at Windows sign-in" task (skip with -NoAutostart).
  5. Starts the Gateway in the background (skip with -NoStart) and copies the local
     Portal key to the clipboard.
  Creates no Azure resources and makes no model calls. Safe to run again to update.

.EXAMPLE
  .\scripts\install.ps1 -TenantId <tenant-guid> -SubscriptionId <subscription-guid>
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
if (-not $Mock -and -not (Get-Command az -ErrorAction SilentlyContinue)) {
  Write-Host '    Azure CLI not found. Either install it (winget install Microsoft.AzureCLI) and run az login, or later switch the default subscription to browser login in the Portal.' -ForegroundColor Yellow
}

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
    if (-not $TenantId -or -not $SubscriptionId) {
      Write-Host '    Azure mode needs the tenant and subscription that hold your Foundry resources (or re-run with -Mock).'
      if (-not $TenantId) { $TenantId = (Read-Host '    Tenant ID').Trim() }
      if (-not $SubscriptionId) { $SubscriptionId = (Read-Host '    Subscription ID').Trim() }
    }
    if ($TenantId -notmatch $guid -or $SubscriptionId -notmatch $guid) { Fail 'Tenant ID and subscription ID must be GUIDs.' }
    $json = @"
{
  "mode": "azure",
  "port": $Port,
  "timeoutMs": 120000,
  "tenantId": "$TenantId",
  "subscriptionId": "$SubscriptionId",
  "models": []
}
"@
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
  Set-Clipboard -Value $key
  Remove-Variable key
  Write-Host ''
  Write-Host "AI Gateway is running: http://127.0.0.1:$port/portal/" -ForegroundColor Green
  Write-Host '  The local Portal key is on your clipboard; paste it on the sign-in page.'
  Write-Host '  Copy it again any time with: npm run --silent credential | Set-Clipboard'
  if (-not $Mock) {
    Write-Host '  Next: in the Portal, Resource inventory -> sync -> add each deployment to the Gateway, then Client setup for VS Code and Copilot CLI.'
  }
  if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$port/portal/" }
}
