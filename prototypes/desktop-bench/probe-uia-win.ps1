# What a Windows screen reader can see in each prototype: a UI Automation (UIA) walk of the app window shortly after
# its first frame. Run inside an interactive desktop session (UIA does not cross sessions).
#   powershell -File probe-uia-win.ps1 -Base C:\bridge-desktop-bench -Out C:\bridge-desktop-bench\results\uia-1 -Reps 3
# Per run: elements exposed, elements with a name, whether the first seeded message ("#0 ...", author "Ece") is
# exposed as text, whether an editable element exists (chat composer), and the control types seen.
param([Parameter(Mandatory)][string]$Base, [Parameter(Mandatory)][string]$Out, [int]$Reps = 3, [string[]]$Only)
$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class UiaWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  public static IntPtr FindTop(int pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) { found = h; return false; } return true; }, IntPtr.Zero);
    return found;
  }
}
'@
New-Item -ItemType Directory -Force $Out | Out-Null
$targets = [ordered]@{
  'electron-list' = @{ exe = "$Base\electron\electron.exe"; args = @("$Base\bridge-desktop-bench\src\electron"); mode = '' }
  'tauri-list'    = @{ exe = "$Base\target\release\bench-tauri.exe"; mode = '' }
  'gpui-list'     = @{ exe = "$Base\target\release\bench-gpui.exe"; mode = '' }
  'iced-list'     = @{ exe = "$Base\target\release\bench-iced.exe"; mode = ''; env = @{ ICED_BACKEND = 'tiny-skia' } }
  'electron-chat' = @{ exe = "$Base\electron\electron.exe"; args = @("$Base\bridge-desktop-bench\src\electron"); mode = 'chat' }
  'tauri-chat'    = @{ exe = "$Base\target\release\bench-tauri.exe"; mode = 'chat' }
  'gpui-chat'     = @{ exe = "$Base\target\release\bench-gpui-chat.exe"; mode = 'chat' }
  # Chromium builds its accessibility tree only once it detects an assistive technology; this switch puts it in
  # the state it has when a screen reader such as NVDA is running.
  'electron-list-a11y' = @{ exe = "$Base\electron\electron.exe"; args = @("$Base\bridge-desktop-bench\src\electron", '--force-renderer-accessibility'); mode = '' }
  'electron-chat-a11y' = @{ exe = "$Base\electron\electron.exe"; args = @("$Base\bridge-desktop-bench\src\electron", '--force-renderer-accessibility'); mode = 'chat' }
}
# powershell -File passes "a,b" as one string, so split it here.
if ($Only) { $Only = @($Only | ForEach-Object { $_ -split ',' } | Where-Object { $_ }) }
if ($Only) { foreach ($k in @($targets.Keys)) { if ($Only -notcontains $k) { $targets.Remove($k) } } }
$results = New-Object System.Collections.ArrayList
foreach ($rep in 1..$Reps) {
  foreach ($name in $targets.Keys) {
    $t = $targets[$name]
    $dir = Join-Path $Out ('{0}-r{1}' -f $name, $rep); New-Item -ItemType Directory -Force $dir | Out-Null
    $env:BENCH_OUT = Join-Path $dir 'app.log'; $env:BENCH_FIXTURE_DIR = "$Base\fixture"; $env:BENCH_WEB_DIR = "$Base\web"
    $env:BENCH_PROFILE = Join-Path $dir 'profile'; $env:WEBVIEW2_USER_DATA_FOLDER = $env:BENCH_PROFILE
    if ($t.mode) { $env:BENCH_MODE = $t.mode } else { Remove-Item Env:BENCH_MODE -ErrorAction SilentlyContinue }
    Remove-Item Env:ICED_BACKEND -ErrorAction SilentlyContinue
    if ($t.env) { foreach ($k in $t.env.Keys) { Set-Item "Env:$k" $t.env[$k] } }
    $start = @{ FilePath = $t.exe; PassThru = $true }; if ($t.args) { $start.ArgumentList = $t.args }
    $p = Start-Process @start
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and -not ((Test-Path $env:BENCH_OUT) -and (Select-String $env:BENCH_OUT -Pattern '^first_frame' -Quiet))) { Start-Sleep -Milliseconds 200 }
    Start-Sleep -Seconds 2
    $r = [ordered]@{ target = $name; rep = $rep; firstFrame = [bool](Test-Path $env:BENCH_OUT) }
    try {
      $h = $p.MainWindowHandle; if ($h -eq [IntPtr]::Zero) { $h = [UiaWin]::FindTop($p.Id) }
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
      $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $names = @($all | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
      $types = @($all | ForEach-Object { $_.Current.ControlType.ProgrammaticName -replace 'ControlType\.', '' } | Group-Object | Sort-Object Count -Descending | Select-Object -First 6 | ForEach-Object { "$($_.Name):$($_.Count)" })
      $r.elements = $all.Count
      $r.named = $names.Count
      $r.firstMessageExposed = [bool]($names | Where-Object { $_ -like '*#0 voice*' -or $_ -eq 'Ece' })
      $r.messageTextExposed = [bool]($names | Where-Object { $_ -match '(voice|media|stream|bridge|screen|share|room)' })
      $r.editable = [bool](@($all | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -or ($_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document -and $_.Current.IsKeyboardFocusable) }).Count)
      $r.types = $types -join ' '
    } catch { $r.error = "$_" }
    [void]$results.Add([pscustomobject]$r)
    Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $p.Id } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Remove-Item $env:BENCH_PROFILE -Recurse -Force -ErrorAction SilentlyContinue
  }
}
$results | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $Out 'uia.json')
"$(Get-Date -Format o) UIA_EXIT=0 runs=$($results.Count)" | Add-Content (Join-Path $Out 'progress.log')
