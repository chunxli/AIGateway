<#
.SYNOPSIS
  One-step setup of the local AI Gateway on this Windows machine.

.DESCRIPTION
  Works on a new machine: save this file anywhere and run it. Each step is skipped when already done.
  1. Node.js 24+ and Git: installed with winget if missing (Node upgraded if too old).
  2. GitHub access: the public repository is cloned anonymously. Only when that fails (for a
     private fork given with -Repo) GitHub CLI is installed and any signed-in account that can
     read the repository is reused, otherwise the browser sign-in opens (gh auth login).
  3. Repository: cloned to -InstallDir (default %USERPROFILE%\AIGateway), or updated with
     git pull when it is already there. Run from inside a clone, the clone itself is used and
     updated with git pull --ff-only. A Gateway already running from that folder is stopped
     before the update and started again afterwards.
  4. npm ci and build.
  5. config\gateway.local.json created if missing (never overwritten): Azure mode with no
     subscriptions or models; the Portal asks you to sign in to Azure and pick subscriptions.
     -Mock creates a mock configuration instead (no Azure, no cost).
  6. Start at Windows sign-in (skip with -NoAutostart), start now (skip with -NoStart), copy the
     local Portal key to the clipboard and open the Portal (skip with -NoBrowser).
  Creates no Azure resources and makes no model calls. Safe to run again to update.

.EXAMPLE
  irm https://raw.githubusercontent.com/chunxli/AIGateway/main/scripts/install.ps1 -OutFile "$env:TEMP\aigw-install.ps1"; powershell -ExecutionPolicy Bypass -File "$env:TEMP\aigw-install.ps1"
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Mock
#>
param(
  [string]$TenantId,
  [string]$SubscriptionId,
  [switch]$Mock,
  [int]$Port = 4317,
  [switch]$NoAutostart,
  [switch]$NoStart,
  [switch]$NoBrowser,
  [string]$InstallDir = (Join-Path $HOME 'AIGateway'),
  [string]$Repo = 'chunxli/AIGateway'
)
$ErrorActionPreference = 'Stop'
function Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }
function Fail([string]$text) { Write-Host "ERROR: $text" -ForegroundColor Red; exit 1 }
function Refresh-Path {
  # winget installs update the machine/user PATH; pick them up without a new window.
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Get-NodeMajor {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
  try { return [int]((& node --version).TrimStart('v').Split('.')[0]) } catch { return 0 }
}
function Ensure-Tool([string]$label, [string]$wingetId, [scriptblock]$ok, [bool]$present) {
  if (& $ok) { Write-Host "    $label`: found"; return }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Fail "$label is missing and winget is not available. Install $label manually, then run this script again."
  }
  $verb = if ($present) { 'upgrade' } else { 'install' }
  Write-Host "    $label`: running winget $verb $wingetId ..."
  $ErrorActionPreference = 'Continue'
  & winget $verb --id $wingetId -e --silent --accept-source-agreements --accept-package-agreements | Out-Host
  Refresh-Path
  if (-not (& $ok)) { Fail "$label could not be installed automatically. Install it manually (winget $verb --id $wingetId -e), open a new PowerShell window and run this script again." }
  Write-Host "    $label`: installed"
}
# Native commands with redirected output must not stop the script in Windows PowerShell 5.1.
function Test-Native([scriptblock]$command) {
  $ErrorActionPreference = 'Continue'
  & $command *> $null
  return $LASTEXITCODE -eq 0
}
function Ensure-RepoAccess([string]$repo) {
  $ErrorActionPreference = 'Continue'
  if (Test-Native { gh repo view $repo --json name }) { Write-Host "    GitHub: signed in with access to $repo"; return }
  # Another signed-in account may have access; use its token for this script only, without switching accounts.
  $status = (& gh auth status 2>&1 | Out-String)
  foreach ($m in [regex]::Matches($status, 'account (\S+)')) {
    $user = $m.Groups[1].Value
    $token = (& gh auth token --user $user 2>$null | Out-String).Trim()
    if (-not $token) { continue }
    $env:GH_TOKEN = $token
    if (Test-Native { gh repo view $repo --json name }) { Write-Host "    GitHub: using signed-in account $user"; return }
    Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
  }
  Write-Host "    GitHub: sign in with an account that can read $repo (a browser window opens)."
  & gh auth login --hostname github.com --web --git-protocol https
  if (-not (Test-Native { gh repo view $repo --json name })) { Fail "The signed-in GitHub account cannot read $repo. Ask the owner for access, then run this script again." }
}

$guid = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
$scriptRepo = if ($PSScriptRoot) { Split-Path -Parent $PSScriptRoot } else { $null }
$inRepo = $scriptRepo -and (Test-Path -LiteralPath (Join-Path $scriptRepo 'package.json')) -and ((Get-Content -LiteralPath (Join-Path $scriptRepo 'package.json') -Raw) -match '"name":\s*"ai-gateway"')

Step 'Checking prerequisites'
Ensure-Tool 'Node.js 24+' 'OpenJS.NodeJS.LTS' { (Get-NodeMajor) -ge 24 } ([bool](Get-Command node -ErrorAction SilentlyContinue))
Write-Host "    Node.js $(& node --version)"

if (-not $inRepo) {
  # Standalone run (new machine): get the repository, then continue with the installer inside it.
  Ensure-Tool 'Git' 'Git.Git' { [bool](Get-Command git -ErrorAction SilentlyContinue) } $false
  Step 'Checking GitHub access'
  # Public repositories need no sign-in; GitHub CLI is only used when anonymous access fails (private fork).
  $env:GIT_TERMINAL_PROMPT = '0'
  $public = Test-Native { git ls-remote "https://github.com/$Repo.git" HEAD }
  Remove-Item Env:GIT_TERMINAL_PROMPT -ErrorAction SilentlyContinue
  if ($public) {
    Write-Host "    GitHub: $Repo is public, no sign-in needed"
  } else {
    Ensure-Tool 'GitHub CLI' 'GitHub.cli' { [bool](Get-Command gh -ErrorAction SilentlyContinue) } $false
    Ensure-RepoAccess $Repo
  }
  $ErrorActionPreference = 'Continue'
  if (Test-Path -LiteralPath (Join-Path $InstallDir '.git')) {
    $origin = (& git -C $InstallDir remote get-url origin 2>$null | Out-String).Trim()
    if ($origin -notmatch [regex]::Escape($Repo) + '(\.git)?$') { Fail "$InstallDir is a different repository ($origin). Use -InstallDir to choose another folder." }
    Step "Updating $InstallDir"
    & git -C $InstallDir pull --ff-only
    if ($LASTEXITCODE -ne 0) { Write-Host '    Could not fast-forward (local changes?); continuing with the current code.' -ForegroundColor Yellow }
  } elseif ((Test-Path -LiteralPath $InstallDir) -and @(Get-ChildItem -LiteralPath $InstallDir -Force).Count) {
    Fail "$InstallDir exists and is not empty. Use -InstallDir to choose another folder."
  } else {
    Step "Cloning $Repo to $InstallDir"
    if ($public) { & git clone "https://github.com/$Repo.git" $InstallDir } else { & gh repo clone $Repo $InstallDir }
    if ($LASTEXITCODE -ne 0) { Fail 'git clone failed.' }
  }
  # The token was only needed for cloning; it must not reach the Gateway's environment.
  Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
  $ErrorActionPreference = 'Stop'
  $forward = @()
  foreach ($k in $PSBoundParameters.Keys) {
    if ($k -in 'InstallDir', 'Repo') { continue }
    $v = $PSBoundParameters[$k]
    if ($v -is [System.Management.Automation.SwitchParameter]) { if ($v.IsPresent) { $forward += "-$k" } }
    else { $forward += "-$k"; $forward += "$v" }
  }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDir 'scripts\install.ps1') @forward
  exit $LASTEXITCODE
}

$root = $scriptRepo
Set-Location -LiteralPath $root
if ((Test-Path -LiteralPath (Join-Path $root '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
  Step 'Updating the code (git pull)'
  $ErrorActionPreference = 'Continue'
  $env:GIT_TERMINAL_PROMPT = '0'
  & git -C $root pull --ff-only
  if ($LASTEXITCODE -ne 0) { Write-Host '    Could not update (offline, local changes or sign-in needed); continuing with the current code.' -ForegroundColor Yellow }
  Remove-Item Env:GIT_TERMINAL_PROMPT -ErrorAction SilentlyContinue
  $ErrorActionPreference = 'Stop'
}
# A Gateway already running from this folder keeps serving the old code (and old limits) until it is
# restarted, so stop it before updating; it is started again below. It is identified by the PID it
# writes to its lock files, so another program on the same port is never stopped.
$wasRunning = $false
$existingConfig = Join-Path $root 'config\gateway.local.json'
if (Test-Path -LiteralPath $existingConfig) {
  $runPort = (Get-Content -LiteralPath $existingConfig -Raw | ConvertFrom-Json).port
  if (-not $runPort) { $runPort = 4317 }
  $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $runPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  $lockPids = @(Get-ChildItem -LiteralPath (Join-Path $root '.local') -Filter '*.lock' -ErrorAction SilentlyContinue | ForEach-Object { (Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue) } | Where-Object { $_ } | ForEach-Object { $_.Trim() })
  if ($listener -and ($lockPids -contains [string]$listener.OwningProcess)) {
    Step "Stopping the running Gateway (PID $($listener.OwningProcess)) to update it"
    # Ask it to stop first so queued ledger writes are flushed and locks released; older versions
    # without the endpoint, or a Gateway that does not stop in time, are terminated.
    $stopped = $false
    $credentialJs = Join-Path $root 'dist\src\credential.js'
    if (Test-Path -LiteralPath $credentialJs) {
      try {
        $key = (& node $credentialJs | Out-String).Trim()
        if ($key) {
          Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$runPort/admin/shutdown" -Headers @{ Authorization = "Bearer $key" } -TimeoutSec 5 | Out-Null
          Wait-Process -Id $listener.OwningProcess -Timeout 15 -ErrorAction SilentlyContinue
          $stopped = -not (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue)
        }
      } catch { $stopped = $false }
      finally { $key = $null }
    }
    if (-not $stopped) {
      Stop-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
      Wait-Process -Id $listener.OwningProcess -Timeout 15 -ErrorAction SilentlyContinue
    }
    $wasRunning = $true
  }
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

$limitsPath = Join-Path $root '.local\real-limits.json'
$isAzure = (Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).mode -eq 'azure'
if ($isAzure -and -not (Test-Path -LiteralPath $limitsPath)) {
  # The built-in limits are small test caps (60 requests in total, 512 output tokens) that reject normal
  # Copilot agent requests. For everyday use start without local caps; set caps in Portal > limits.
  Step 'Setting local request limits to unlimited (change on the Portal limits page)'
  New-Item -ItemType Directory -Force -Path (Join-Path $root '.local') | Out-Null
  [IO.File]::WriteAllText($limitsPath, '{"total":null,"opus":null,"image":null,"reasoning":null,"maxOutput":null}', (New-Object Text.UTF8Encoding $false))
  Write-Host '    Applies at the next Gateway start. Model calls are billed to your Azure subscription.'
}

if (-not $NoAutostart) {
  Step 'Registering start at Windows sign-in'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\autostart.ps1') install
  if ($LASTEXITCODE -ne 0) { Fail 'Could not register the logon task.' }
}

if ($NoStart -and $wasRunning) {
  Step 'Restarting the Gateway that was running before the update'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\start-gateway.ps1')
  if ($LASTEXITCODE -ne 0) { Fail 'The Gateway did not start; see .local\autostart.log and .local\gateway.err.log.' }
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
