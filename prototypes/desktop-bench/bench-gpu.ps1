# usage: powershell -File bench-gpu.ps1 -Name <run> -Rounds 10 -Configs configs-gpu.json [-Cold] [-ScrollS 10]
param([Parameter(Mandatory)][string]$Name, [int]$Rounds = 10, [string]$Configs = 'configs-gpu.json', [switch]$Cold, [int]$ScrollS = 10)
$here = $PSScriptRoot
$dir = "D:\bridge-desktop-bench\results\$Name"
New-Item -ItemType Directory -Force $dir | Out-Null
Remove-Item "$dir\stop" -ErrorAction SilentlyContinue
$sampler = Start-Process powershell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$here\gpu-sampler.ps1", '-Out', "$dir\gpu.csv", '-Seconds', '21600', '-Stop', "$dir\stop" -WindowStyle Hidden -PassThru
Start-Sleep 5
$envs = "BENCH_SCROLL_S=$ScrollS" + $(if ($Cold) { ' BENCH_COLD=1' } else { '' })
$wslScript = '/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/desktop-bench/bench-gpu.sh'
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- env $envs.Split(' ') bash $wslScript $Name $Rounds $Configs
New-Item -ItemType File "$dir\stop" -Force | Out-Null
$sampler.WaitForExit(15000) | Out-Null
