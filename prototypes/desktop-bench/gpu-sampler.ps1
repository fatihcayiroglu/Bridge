# Windows-side GPU sampler for the desktop benchmark (WSL apps render through the host GPU driver, so
# per-process attribution is not possible; one app runs at a time and totals are attributed to it).
# Writes one CSV line per adapter per second: unix ms, adapter LUID, 3D engine %, dedicated MB, shared MB,
# plus the NVIDIA board's power draw and utilisation from nvidia-smi.
#   powershell -File gpu-sampler.ps1 -Out D:\bridge-desktop-bench\results\gpu.csv -Seconds 3600
param([Parameter(Mandatory)][string]$Out, [int]$Seconds = 3600, [string]$Stop)
$ErrorActionPreference = 'SilentlyContinue'
"t,luid,util3d,dedicatedMB,sharedMB,nvPowerW,nvUtil,nvMemMB,utilOther" | Set-Content -Encoding ascii $Out
$nvsmi = 'C:\Windows\System32\nvidia-smi.exe'
$end = (Get-Date).AddSeconds($Seconds)
while ((Get-Date) -lt $end -and -not ($Stop -and (Test-Path $Stop))) {
  $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $samples = (Get-Counter -Counter '\GPU Engine(*)\Utilization Percentage', '\GPU Adapter Memory(*)\Dedicated Usage', '\GPU Adapter Memory(*)\Shared Usage' -MaxSamples 1).CounterSamples
  $nv = (& $nvsmi --query-gpu=power.draw,utilization.gpu,memory.used --format=csv,noheader,nounits 2>$null) -split ',\s*'
  $per = @{}
  foreach ($s in $samples) {
    if ($s.InstanceName -notmatch 'luid_(0x[0-9a-f]+_0x[0-9a-f]+)') { continue }
    $l = $Matches[1]
    if (-not $per[$l]) { $per[$l] = @{ u = 0.0; d = 0.0; s = 0.0; o = 0.0 } }
    # 3D engine summed across processes; the busiest other engine (compute, copy, video) kept separately.
    if ($s.Path -match 'utilization percentage') {
      if ($s.InstanceName -match 'engtype_3d') { $per[$l].u += $s.CookedValue } else { $per[$l].o = [math]::Max($per[$l].o, $s.CookedValue) }
    }
    elseif ($s.Path -match 'dedicated usage') { $per[$l].d = $s.CookedValue / 1MB }
    elseif ($s.Path -match 'shared usage') { $per[$l].s = $s.CookedValue / 1MB }
  }
  $inv = [Globalization.CultureInfo]::InvariantCulture
  $lines = foreach ($l in $per.Keys) {
    [string]::Format($inv, '{0},{1},{2:F1},{3:F0},{4:F0},{5},{6},{7},{8:F1}', $t, $l, [math]::Min(100, $per[$l].u), $per[$l].d, $per[$l].s, $nv[0], $nv[1], $nv[2], [math]::Min(100, $per[$l].o))
  }
  $lines | Add-Content -Encoding ascii $Out
}
