# Runs ON bridge-windows-vm through `az vm run-command invoke ... --scripts @vm-task.ps1 --parameters ...` (as SYSTEM).
# Registers and starts one one-shot scheduled task for workstream G4, then returns. It never stores credentials and
# never enables autologon: interactive tasks use the owner's existing RDP logon session through
# New-ScheduledTaskPrincipal -LogonType Interactive (they run only while that session is logged on).
#   -Name g4-build|g4-probe-...  -Script C:\bridge-g4\...\x.ps1  -Arguments '...'  -Interactive (switch)
param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Script, [string]$Arguments = '', [switch]$Interactive)
$ErrorActionPreference = 'Stop'
if ($Name -notlike 'g4-*') { 'REFUSED: G4 registers only g4-* tasks'; exit 1 }
# One GUI run at a time on this VM (shared with G1): refuse while any other interactive bench/probe task runs.
$busy = Get-ScheduledTask | Where-Object { $_.State -eq 'Running' -and $_.TaskName -ne $Name -and ($_.TaskName -like 'bridge-*' -or $_.TaskName -like 'g1-*' -or $_.TaskName -like 'g4-*') }
if ($busy) { "BUSY: $(($busy | ForEach-Object TaskName) -join ',')"; exit 2 }
$cmd = "-NoProfile -ExecutionPolicy Bypass -File `"$Script`" $Arguments"
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $cmd
if ($Interactive) {
  $sessions = (quser 2>&1 | Out-String)
  if ($sessions -notmatch 'bridgewinadmin\s+\S*\s+\d+\s+Active') { "NO_ACTIVE_INTERACTIVE_SESSION`n$sessions"; exit 3 }
  $p = New-ScheduledTaskPrincipal -UserId 'bridge-win\bridgewinadmin' -LogonType Interactive -RunLevel Limited
} else {
  $p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
}
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 2) -AllowStartIfOnBatteries
Register-ScheduledTask -TaskName $Name -Action $a -Principal $p -Settings $s -Force | Out-Null
Start-ScheduledTask -TaskName $Name
Start-Sleep -Seconds 2
"TASK_STARTED $Name state=$((Get-ScheduledTask -TaskName $Name).State) interactive=$Interactive"
