# Runs ON bridge-windows-vm through run-command (read-only). Prints G4 task states, the RDP sessions, other running
# bridge/G1 tasks (to respect the one-GUI-run-at-a-time rule) and the tail of the given G4 log files.
param([string]$Logs = '', [int]$Tail = 25)
"QUSER:"; quser 2>&1 | Out-String
"TASKS:"; Get-ScheduledTask | Where-Object { $_.TaskName -like 'g4-*' -or $_.TaskName -like 'g1-*' -or $_.TaskName -like 'bridge-*' } |
  ForEach-Object { "{0} {1}" -f $_.TaskName, $_.State }
"FREE_C_GB: {0:N1}" -f ((Get-PSDrive C).Free / 1GB)
foreach ($l in ($Logs -split ',' | Where-Object { $_ })) {
  "== $l"
  if (Test-Path $l) { Get-Content $l -Tail $Tail } else { 'MISSING' }
}
