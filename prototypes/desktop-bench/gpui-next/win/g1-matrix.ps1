# G1 interleaved GPUI matrix on the Windows VM. Runs inside the interactive RDP session (session 2), started by a
# one-shot scheduled task with the Interactive logon type (no stored password). Same runner, fixture and workloads as
# the 10 Dec matrix (run-benchmark.ps1); each configuration runs once per round, in an order rotated per round.
#   powershell -File g1-matrix.ps1 -Out C:\bridge-desktop-bench\g1\results\<name> -Rounds 10 -Configs base,next -Phases list,chat
# Per run: <Out>\<phase>\<config>\rNN\00-<cand>\{app.log,samples.csv}, frames.csv (GPUI_FRAME_STATS, fork builds only),
# threads.csv (per-thread CPU by start module, sampled every 500 ms). Progress in <Out>\progress.log.
param(
  [Parameter(Mandatory)][string]$Out,
  [int]$Rounds = 3,
  [string[]]$Phases = @('list'),
  [Parameter(Mandatory)][string[]]$Configs,
  [string]$Base = 'C:\bridge-desktop-bench'
)
$ErrorActionPreference = 'Continue'
# powershell -File passes "a,b" as one string; accept both forms.
$Configs = @($Configs | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$Phases = @($Phases | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$G = "$Base\g1"
$runner = "$Base\bridge-desktop-bench\src\run-benchmark.ps1"
New-Item -ItemType Directory -Force $Out | Out-Null
$P = Join-Path $Out 'progress.log'
function W($m) { "$(Get-Date -Format o) $m" | Add-Content $P }

# exe: binary per phase; env: extra environment; stats: write frames.csv (fork builds only); sync: GPU wait (profiling only).
function Exe($dir, $name) { "$G\bin\$dir\$name" }
$all = @{
  'base'          = @{ only = 'gpui'; list = Exe 'baseline' 'bench-gpui.exe'; chat = Exe 'baseline' 'bench-gpui-chat.exe'; env = @{} }
  'electron'      = @{ only = 'electron'; env = @{} }
}
# Fork builds: bin\<label>\bench-gpui-next(.exe|-chat.exe). Config names: <label>[+mod...], mods: stats, sync, sync2,
# nodcomp (GPUI_DISABLE_DIRECT_COMPOSITION), fastoff (GPUI_QUAD_FAST_PATH=0), dump (GPUI_FRAME_DUMP=<run>\frame.bmp).
foreach ($c in $Configs) {
  if ($all.ContainsKey($c)) { continue }
  $label, $mods = $c -split '\+', 2
  $e = @{}
  if ($mods -match 'stats|sync|nodcomp') { $e['__stats'] = '1' }
  if ($mods -match 'sync2') { $e['GPUI_FRAME_STATS_SYNC'] = '2' } elseif ($mods -match 'sync') { $e['GPUI_FRAME_STATS_SYNC'] = '1' }
  if ($mods -match 'nodcomp') { $e['GPUI_DISABLE_DIRECT_COMPOSITION'] = '1' }
  if ($mods -match 'fastoff') { $e['GPUI_QUAD_FAST_PATH'] = '0' }
  if ($mods -match 'dump') { $e['__dump'] = '1' }
  # Profiling-only ablations (GPUI_DIAG); never used for correctness or fps evidence.
  $d = @(); foreach ($m in @{ skipq = 'skip-quads'; opaq = 'opaque-quads'; noclip = 'no-clip'; constq = 'const-quads' }.GetEnumerator()) { if ($mods -match $m.Key) { $d += $m.Value } }
  if ($d.Count) { $e['GPUI_DIAG'] = $d -join ',' }
  $all[$c] = @{ only = 'gpui'; list = Exe $label 'bench-gpui-next.exe'; chat = Exe $label 'bench-gpui-next-chat.exe'; env = $e }
}
foreach ($c in $Configs) { foreach ($ph in $Phases) { $x = $all[$c][$ph]; if ($x -and -not (Test-Path $x)) { W "MISSING $c $ph $x"; W 'MATRIX_EXIT=1'; exit 1 } } }

$sampler = {
  param($Csv, $Stop)
  'ms,tid,startModule,cpuMs' | Set-Content $Csv
  $mods = $null; $t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  while (-not (Test-Path $Stop)) {
    $p = Get-Process -Name 'bench-gpui*' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($p) {
      if (-not $mods) { try { $mods = @($p.Modules | ForEach-Object { [pscustomobject]@{ n = $_.ModuleName; b = [int64]$_.BaseAddress; e = [int64]$_.BaseAddress + $_.ModuleMemorySize } }) } catch { } }
      $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $t0
      $lines = foreach ($t in $p.Threads) {
        $a = [int64]$t.StartAddress; $m = 'unknown'
        if ($mods) { foreach ($x in $mods) { if ($a -ge $x.b -and $a -lt $x.e) { $m = $x.n; break } } }
        try { '{0},{1},{2},{3}' -f $now, $t.Id, $m, [int]$t.TotalProcessorTime.TotalMilliseconds } catch { }
      }
      $lines | Add-Content $Csv
    }
    Start-Sleep -Milliseconds 500
  }
}

$id = [Security.Principal.WindowsIdentity]::GetCurrent().Name
W "MATRIX_START user=$id session=$((Get-Process -Id $PID).SessionId) rounds=$Rounds phases=$($Phases -join ',') configs=$($Configs -join ',')"
W ("HOST " + ((Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name) $($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)@$($_.CurrentRefreshRate)Hz" }) -join '; '))
W ("SESSION " + ((query user 2>&1) -join ' | '))
foreach ($c in $Configs) { foreach ($ph in $Phases) { $x = $all[$c][$ph]; if ($x) { W "BINARY $c $ph $((Get-FileHash $x).Hash) $x" } } }
$env:BENCH_STDERR = '1'; $env:RUST_LOG = 'info'; $env:RUST_BACKTRACE = '1'
$known = @('BENCH_MODE', 'GPUI_FRAME_STATS', 'GPUI_FRAME_STATS_SYNC', 'GPUI_DISABLE_DIRECT_COMPOSITION', 'GPUI_QUAD_FAST_PATH', 'GPUI_FRAME_DUMP', 'GPUI_FRAME_DUMP_AT', 'GPUI_DIAG')

foreach ($phase in $Phases) {
  for ($round = 0; $round -lt $Rounds; $round++) {
    $order = 0..($Configs.Count - 1) | ForEach-Object { $Configs[($_ + $round) % $Configs.Count] }
    foreach ($name in $order) {
      $c = $all[$name]
      foreach ($k in $known) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
      $dir = Join-Path $Out ('{0}\{1}\r{2:D2}' -f $phase, ($name -replace '\+', '_'), $round)
      New-Item -ItemType Directory -Force $dir | Out-Null
      if ($phase -eq 'chat') { $env:BENCH_MODE = 'chat' }
      foreach ($k in $c.env.Keys) { if ($k -notlike '__*') { Set-Item "Env:$k" $c.env[$k] } }
      # Frame 2 is the first settled frame of the static first screen (before any scroll or stream), so dumps compare equal content.
      if ($c.env['__dump']) { $env:GPUI_FRAME_DUMP = Join-Path $dir 'frame.bmp'; $env:GPUI_FRAME_DUMP_AT = '2' }
      if ($c.env['__stats']) { $env:GPUI_FRAME_STATS = Join-Path $dir 'frames.csv' }
      $a = @{ Rounds = 1; Out = $dir; Base = $Base; Only = $c.only; Label = $name }
      if ($c[$phase]) { $a.ExeOverride = $c[$phase] }
      if ($phase -eq 'chat') { $a.Keys = $true }
      $stop = Join-Path $dir 'sampler.stop'
      $job = if ($c.env['__stats']) { Start-Job -ScriptBlock $sampler -ArgumentList (Join-Path $dir 'threads.csv'), $stop } else { $null }
      $output = @(& $runner @a 2>&1)
      if ($job) { New-Item -ItemType File $stop -Force | Out-Null; Wait-Job $job -Timeout 10 | Out-Null; Remove-Job $job -Force }
      W "RUN $phase r$round $name :: $($output | Select-Object -First 1)"
    }
  }
  W "PHASE_DONE $phase"
}
W 'MATRIX_EXIT=0'
