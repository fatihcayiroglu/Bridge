# Interleaved benchmark of the desktop prototypes. Windows, interactive desktop session required.
#   powershell -File run-benchmark.ps1 -Rounds 10 -Out D:\bridge-desktop-bench\results\run1
[CmdletBinding()]
param(
  [int]$Rounds = 10,
  [Parameter(Mandatory)][string]$Out,
  [string]$Base = 'D:\bridge-desktop-bench',
  [string[]]$Only,
  # Extra Electron switches and a label for this configuration (GPU preference, frame cap).
  [string[]]$ElectronArgs = @(),
  [string]$Label = 'electron',
  # Optional: a different binary for the single candidate in -Only (e.g. bench-gpui-chat.exe).
  [string]$ExeOverride,
  # Optional (chat workload): after the app logs typing_ready, send 30 OS key presses (keybd_event) at about
  # 130 ms intervals into its foreground window, logging each injection time.
  [switch]$Keys
)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class BenchWindow {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  // First visible top-level window of a process (Process.MainWindowHandle stays zero for some toolkits).
  public static IntPtr FindTop(int pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
  // A synthetic Alt press lifts the foreground lock that otherwise stops a background task from focusing a window.
  public static bool Focus(IntPtr h) { keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); SetForegroundWindow(h); return GetForegroundWindow() == h; }
  public struct RECT { public int Left, Top, Right, Bottom; }
}
'@

$candidates = [ordered]@{
  electron = @{ Exe = "$Base\electron\electron.exe"; Args = @("$here\electron") + $ElectronArgs }
  tauri    = @{ Exe = "$Base\target\release\bench-tauri.exe"; Args = @() }
  gpui     = @{ Exe = "$Base\target\release\bench-gpui.exe"; Args = @() }
  iced     = @{ Exe = "$Base\target\release\bench-iced.exe"; Args = @() }
  slint    = @{ Exe = "$Base\target\release\bench-slint.exe"; Args = @() }
}
$names = @($candidates.Keys | Where-Object { -not $Only -or $Only -contains $_ })
if ($ExeOverride) {
  if ($names.Count -ne 1) { throw '-ExeOverride needs exactly one candidate in -Only' }
  $candidates[$names[0]].Exe = $ExeOverride
}
foreach ($n in $names) { if (-not (Test-Path $candidates[$n].Exe)) { throw "missing binary: $($candidates[$n].Exe)" } }
New-Item -ItemType Directory -Force $Out | Out-Null

function Get-Tree([int]$Root) {
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, WorkingSetSize, PrivatePageCount, KernelModeTime, UserModeTime
  $ids = New-Object System.Collections.Generic.HashSet[int]
  [void]$ids.Add($Root)
  do { $added = $false; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added = $true } } } while ($added)
  @($all | Where-Object { $ids.Contains([int]$_.ProcessId) })
}
function Now-Ms { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

$runs = New-Object System.Collections.ArrayList
for ($round = 0; $round -lt $Rounds; $round++) {
  # Rotate the order so no candidate always runs first or last.
  $order = 0..($names.Count - 1) | ForEach-Object { $names[($_ + $round) % $names.Count] }
  foreach ($name in $order) {
    $c = $candidates[$name]
    $tag = if ($name -eq 'electron') { $Label } else { $name }
    $dir = Join-Path $Out ('{0:D2}-{1}' -f $round, $tag)
    New-Item -ItemType Directory -Force $dir | Out-Null
    $log = Join-Path $dir 'app.log'
    Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
    $env:BENCH_OUT = $log
    $env:BENCH_FIXTURE_DIR = "$Base\fixture"
    $env:BENCH_WEB_DIR = "$Base\web"
    $env:BENCH_PROFILE = Join-Path $dir 'profile'
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $dir 'profile'

    $spawn = Now-Ms
    $start = @{ FilePath = $c.Exe; PassThru = $true }
    if ($c.Args.Count) { $start.ArgumentList = $c.Args }
    # BENCH_STDERR=1 keeps each app's stderr (renderer and adapter logs) next to its app.log.
    if ($env:BENCH_STDERR) { $start.RedirectStandardError = Join-Path $dir 'stderr.txt' }
    $process = Start-Process @start
    $samples = New-Object System.Collections.ArrayList
    $injected = @()
    $focusedForKeys = $null
    $hwnd = [IntPtr]::Zero
    $raised = $false
    $client = $null
    $deadline = $spawn + 90000
    while (-not $process.HasExited -and (Now-Ms) -lt $deadline) {
      $process.Refresh()
      if (-not $raised) {
        $hwnd = $process.MainWindowHandle
        if ($hwnd -eq [IntPtr]::Zero) { $hwnd = [BenchWindow]::FindTop($process.Id) }
        if ($hwnd -ne [IntPtr]::Zero) {
          # HWND_TOPMOST, keep size and position.
          [void][BenchWindow]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0043)
          $focused = [BenchWindow]::Focus($hwnd)
          $raised = $true
        }
      }
      # @() matters: a one-process app returns a single CimInstance, whose .Count is empty in Windows PowerShell 5.1,
      # which silently dropped every sample for single-process candidates (GPUI, Iced) in the first 10-round matrix.
      $tree = @(Get-Tree $process.Id)
      if ($tree.Count) {
        [void]$samples.Add([pscustomobject]@{
          t = Now-Ms
          processes = $tree.Count
          workingSet = ($tree | Measure-Object WorkingSetSize -Sum).Sum
          privateBytes = ($tree | Measure-Object PrivatePageCount -Sum).Sum
          cpu100ns = ($tree | ForEach-Object { [double]$_.KernelModeTime + [double]$_.UserModeTime } | Measure-Object -Sum).Sum
        })
        if ($raised -and -not $client) {
          $rect = New-Object BenchWindow+RECT
          if ([BenchWindow]::GetClientRect($hwnd, [ref]$rect) -and $rect.Right -gt 0) {
            $client = "$($rect.Right)x$($rect.Bottom)@$([BenchWindow]::GetDpiForWindow($hwnd))dpi"
          }
        }
      }
      if ($Keys -and -not $injected.Count -and $raised -and (Test-Path $log) -and (Select-String -LiteralPath $log -Pattern '^typing_ready ' -Quiet)) {
        $focusedForKeys = [BenchWindow]::Focus($hwnd)
        Start-Sleep -Milliseconds 200
        for ($k = 0; $k -lt 30; $k++) {
          $vk = [byte](0x41 + ($k % 26))
          $injected += Now-Ms
          [BenchWindow]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
          [BenchWindow]::keybd_event($vk, 0, 2, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 130
        }
      }
      Start-Sleep -Milliseconds 150
    }
    $timedOut = -not $process.HasExited
    if ($timedOut) { Get-Tree $process.Id | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
    $samples | Export-Csv -NoTypeInformation (Join-Path $dir 'samples.csv')
    $lines = if (Test-Path $log) { Get-Content -LiteralPath $log } else { @() }
    $marks = @{}
    $info = @{}
    $frames = @()
    foreach ($line in $lines) {
      $key, $value = $line -split ' ', 2
      if ($key -eq 'frames') { $frames = @($value -split ',' | ForEach-Object { [double]$_ }) }
      elseif ($value -match '^-?\d+$') { $marks[$key] = [long]$value }
      else { $info[$key] = $value }
    }
    [void]$runs.Add([pscustomobject]@{
      round = $round; name = $tag; info = $info; spawn = $spawn; timedOut = $timedOut; marks = $marks; frames = $frames; client = $client; injected = $injected; focusedForKeys = $focusedForKeys
      complete = [bool]($marks.done -and $frames.Count)
    })
    '{0:D2} {1,-9} complete={2} startup_ms={3} frames={4} client={5}' -f $round, $name, [bool]($marks.done -and $frames.Count), $(if ($marks.first_frame) { $marks.first_frame - $spawn } else { '-' }), $frames.Count, $client
    Remove-Item -LiteralPath $env:BENCH_PROFILE -Recurse -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
}
$runs | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $Out 'runs.json')
"runs=$($runs.Count) incomplete=$(@($runs | Where-Object { -not $_.complete }).Count)"
