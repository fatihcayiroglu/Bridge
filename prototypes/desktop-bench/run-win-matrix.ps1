# Interleaved Windows matrix for the desktop prototypes, run inside an interactive desktop session (not session 0).
# Each round runs every configuration of a phase once, in an order rotated per round, through run-benchmark.ps1.
#   powershell -File run-win-matrix.ps1 -Base C:\bridge-desktop-bench -Out C:\bridge-desktop-bench\results\win-rdp-1 -Rounds 10
# Layout: <Out>/<phase>/<config>/rNN/ (runs.json, 00-<tag>/app.log, samples.csv, stderr.txt). Progress in <Out>/progress.log.
param([Parameter(Mandatory)][string]$Base, [Parameter(Mandatory)][string]$Out, [int]$Rounds = 10, [string[]]$Phases = @('list', 'chat'))
$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot
New-Item -ItemType Directory -Force $Out | Out-Null
$P = Join-Path $Out 'progress.log'
function W($m) { "$(Get-Date -Format o) $m" | Add-Content $P }

# Each configuration: candidate, optional Electron switches, environment, optional binary override.
$matrix = [ordered]@{
  list = [ordered]@{
    'electron-default' = @{ only = 'electron'; args = @(); env = @{} }
    'electron-sw'      = @{ only = 'electron'; args = @('--disable-gpu'); env = @{} }
    'tauri-webview2'   = @{ only = 'tauri'; env = @{} }
    'gpui-dx11'        = @{ only = 'gpui'; env = @{} }
    'iced-wgpu'        = @{ only = 'iced'; env = @{ ICED_BACKEND = 'wgpu' } }
    'iced-tinyskia'    = @{ only = 'iced'; env = @{ ICED_BACKEND = 'tiny-skia' } }
    'slint-default'    = @{ only = 'slint'; env = @{} }
  }
  chat = [ordered]@{
    'electron-default' = @{ only = 'electron'; args = @(); env = @{ BENCH_MODE = 'chat' } }
    'electron-sw'      = @{ only = 'electron'; args = @('--disable-gpu'); env = @{ BENCH_MODE = 'chat' } }
    'tauri-webview2'   = @{ only = 'tauri'; env = @{ BENCH_MODE = 'chat' } }
    'gpui-dx11'        = @{ only = 'gpui'; exe = "$Base\target\release\bench-gpui-chat.exe"; env = @{ BENCH_MODE = 'chat' } }
  }
}

$id = [Security.Principal.WindowsIdentity]::GetCurrent().Name
W "MATRIX_START user=$id session=$((Get-Process -Id $PID).SessionId) rounds=$Rounds phases=$($Phases -join ',')"
W ("HOST " + ((Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name) $($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)@$($_.CurrentRefreshRate)Hz" }) -join '; '))
W ("POWER " + ((powercfg /getactivescheme) -join ' '))
$env:BENCH_STDERR = '1'; $env:RUST_LOG = 'info'; $env:RUST_BACKTRACE = '1'
$known = @('BENCH_MODE', 'ICED_BACKEND')

foreach ($phase in $Phases) {
  $configs = $matrix[$phase]; $names = @($configs.Keys)
  for ($round = 0; $round -lt $Rounds; $round++) {
    $order = 0..($names.Count - 1) | ForEach-Object { $names[($_ + $round) % $names.Count] }
    foreach ($name in $order) {
      $c = $configs[$name]
      foreach ($k in $known) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
      foreach ($k in $c.env.Keys) { Set-Item "Env:$k" $c.env[$k] }
      $dir = Join-Path $Out ('{0}\{1}\r{2:D2}' -f $phase, $name, $round)
      $a = @{ Rounds = 1; Out = $dir; Base = $Base; Only = $c.only; Label = $name }
      if ($c.args) { $a.ElectronArgs = $c.args }
      if ($c.exe) { $a.ExeOverride = $c.exe }
      if ($phase -eq 'chat') { $a.Keys = $true }
      # Collect all output first: piping into Select-Object -First stops the runner before it writes runs.json.
      $output = @(& "$here\run-benchmark.ps1" @a 2>&1)
      $line = ($output | Select-Object -First 1)
      W "RUN $phase r$round $name :: $line"
    }
  }
  W "PHASE_DONE $phase"
}
W 'MATRIX_EXIT=0'
