# Native Windows Electron (DirectX through ANGLE) in several configurations, interleaved round by round,
# with the GPU sampler running. Rust candidates cannot run natively here (Smart App Control blocks locally
# built executables), so this measures the production shell only.
#   powershell -File bench-win.ps1 -Name win-10rounds -Rounds 10
param([Parameter(Mandatory)][string]$Name, [int]$Rounds = 10)
$here = $PSScriptRoot
$dir = "D:\bridge-desktop-bench\results\$Name"
New-Item -ItemType Directory -Force $dir | Out-Null
Remove-Item "$dir\stop" -ErrorAction SilentlyContinue
$configs = [ordered]@{
  'win-default'      = @()
  'win-nv'           = @('--force_high_performance_gpu')
  'win-igpu'         = @('--force_low_power_gpu')
  'win-nv-uncapped'  = @('--force_high_performance_gpu', '--disable-frame-rate-limit', '--disable-gpu-vsync')
  'win-sw'           = @('--disable-gpu')
}
$sampler = Start-Process powershell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$here\gpu-sampler.ps1", '-Out', "$dir\gpu.csv", '-Seconds', '21600', '-Stop', "$dir\stop" -WindowStyle Hidden -PassThru
Start-Sleep 5
$all = New-Object System.Collections.ArrayList
$names = @($configs.Keys)
for ($round = 0; $round -lt $Rounds; $round++) {
  $order = 0..($names.Count - 1) | ForEach-Object { $names[($_ + $round) % $names.Count] }
  foreach ($label in $order) {
    $out = Join-Path $dir ('r{0:D2}-{1}' -f $round, $label)
    & "$here\run-benchmark.ps1" -Rounds 1 -Out $out -Only electron -Label $label -ElectronArgs $configs[$label] | Select-Object -Last 1
    $runs = Get-Content (Join-Path $out 'runs.json') -Raw | ConvertFrom-Json
    foreach ($r in @($runs)) { $r.round = $round; [void]$all.Add($r) }
  }
}
New-Item -ItemType File "$dir\stop" -Force | Out-Null
$sampler.WaitForExit(15000) | Out-Null
$all | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8 (Join-Path $dir 'runs.json')
"runs=$($all.Count)"
