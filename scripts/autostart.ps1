<#
  Manages the "start AI Gateway at logon" task for the current Windows user.
    install   - create or update the task (runs scripts\start-gateway.ps1 30 s after logon)
    uninstall - remove the task (does not stop a running Gateway)
    status    - show the task and whether the Gateway is running
  The task runs as the current user with standard rights, so that user's Azure CLI login, DPAPI-protected
  local key and saved browser logins are available. It starts at Windows sign-in, not before.
#>
param([Parameter(Mandatory)][ValidateSet('install', 'uninstall', 'status')][string]$Action)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$taskName = 'AI Gateway (local)'
$user = "$env:USERDOMAIN\$env:USERNAME"
$script = Join-Path $root 'scripts\start-gateway.ps1'

switch ($Action) {
  'install' {
    $taskAction = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $root `
      -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $trigger.Delay = 'PT30S'
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $trigger -Settings $settings -Principal $principal `
      -Description "Starts the local AI Gateway ($root) at logon. Managed by scripts\autostart.ps1." -Force | Out-Null
    Write-Output "Installed task '$taskName' for $user. The Gateway starts 30 seconds after you sign in to Windows."
  }
  'uninstall' {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
      Write-Output "Removed task '$taskName'. A running Gateway keeps running until stopped."
    } else { Write-Output "Task '$taskName' is not installed." }
  }
  'status' {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
      $info = Get-ScheduledTaskInfo -TaskName $taskName
      Write-Output "Task: installed ($($task.State)); last run $($info.LastRunTime); last result 0x$('{0:X}' -f $info.LastTaskResult)"
    } else { Write-Output 'Task: not installed' }
    $running = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'dist\\src\\main\.js' })
    Write-Output ('Gateway: ' + $(if ($running.Count) { "running (PID $($running.ProcessId -join ', '))" } else { 'not running' }))
    $log = Join-Path $root '.local\autostart.log'
    if (Test-Path -LiteralPath $log) { Write-Output 'Recent start log:'; Get-Content -LiteralPath $log -Tail 5 }
  }
}
