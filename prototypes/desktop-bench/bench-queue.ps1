# Runs the remaining WSL measurements one after another once the chat run has finished:
# cold start (page cache dropped before each launch, short scroll), then the long session (120 s scroll).
param([string]$WaitFor = 'D:\bridge-desktop-bench\results\chat-10rounds-20261201\runs-raw.tgz')
$here = $PSScriptRoot
while (-not (Test-Path $WaitFor)) { Start-Sleep 15 }
Start-Sleep 10
& powershell -NoProfile -ExecutionPolicy Bypass -File "$here\bench-gpu.ps1" -Name cold-10rounds-20261201 -Rounds 10 -Configs configs-cold.json -Cold -ScrollS 3 *> D:\bridge-desktop-bench\results\cold-10rounds-20261201.log
& powershell -NoProfile -ExecutionPolicy Bypass -File "$here\bench-gpu.ps1" -Name long-10rounds-20261201 -Rounds 10 -Configs configs-long.json -ScrollS 120 *> D:\bridge-desktop-bench\results\long-10rounds-20261201.log
'queue done'
