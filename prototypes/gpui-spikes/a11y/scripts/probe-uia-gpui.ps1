# UI Automation probe for Bridge GPUI windows with the AccessKit patch (workstream G4, 2026-12-10).
# Run inside the interactive desktop session (UIA does not cross sessions), e.g. via a scheduled task with
# New-ScheduledTaskPrincipal -LogonType Interactive.
#
#   powershell -MTA -File probe-uia-gpui.ps1 -Exe C:\...\a11y-demo.exe -Profile spike -Out C:\...\uia-spike-1
#   powershell -MTA -File probe-uia-gpui.ps1 -Exe C:\...\a11y_fixture.exe -Profile client-fixture -Out C:\...\uia-client-1 -NoActivate
# Generate the test-only interop assembly with the Windows SDK's x64 TlbImp.exe:
#   TlbImp.exe C:\Windows\System32\UIAutomationCore.dll /out:Bridge.G4.NativeUIA.dll /namespace:Bridge.G4.NativeUIA /machine:X64
#
# What it proves, per check: a named element exists with the expected UIA control type and patterns, and an assistive
# technology can operate it (ValuePattern.SetValue round-trip, TextPattern text, Invoke, SelectionItem.Select) and
# receive live-region announcements (UIA LiveRegionChanged events). It does not prove what a screen reader speaks;
# that needs a real NVDA run (separate evidence).
#
# Outputs in -Out: tree-*.json (every element: name, control type, patterns, offscreen, rect),
# events.json (LiveRegionChanged: time and sender name), checks.json, progress.log (PROBE_EXIT=n; 0 only if
# every check passed). The only text the probe types is the fixed string in $ProbeText.
param(
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][ValidateSet('spike', 'client-fixture')][string]$Profile,
  [Parameter(Mandatory)][string]$Out,
  [string[]]$ExeArgs = @(),
  [string]$NativeUiaInterop = (Join-Path $PSScriptRoot 'Bridge.G4.NativeUIA.dll'),
  [switch]$NoActivate,
  [int]$LiveSeconds = 24
)
$ErrorActionPreference = 'Continue'
if ($NoActivate -and $Profile -ne 'client-fixture') { throw '-NoActivate requires the client fixture' }
New-Item -ItemType Directory -Force $Out | Out-Null
$progress = Join-Path $Out 'progress.log'
function P($m) { "$(Get-Date -Format o) $m" | Add-Content -Encoding utf8 $progress }
P "PROBE_START profile=$Profile exe=$Exe session=$((Get-Process -Id $PID).SessionId) user=$env:USERNAME"
$ProbeText = 'uia probe ışğ 1'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne [Threading.ApartmentState]::MTA) {
  throw 'Run this UI Automation probe with powershell.exe -MTA'
}
$interop = (Resolve-Path -LiteralPath $NativeUiaInterop -ErrorAction Stop).Path
Add-Type -Path $interop -ErrorAction Stop
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase, $interop -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using Native = Bridge.G4.NativeUIA;

public static class G4Uia {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
  static extern int GetWindowTextW(IntPtr h, StringBuilder title, int capacity);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int width, int height, uint flags);

  public static bool IsForegroundProcess(int pid) {
    uint foregroundPid;
    GetWindowThreadProcessId(GetForegroundWindow(), out foregroundPid);
    return foregroundPid == pid;
  }

  public static IntPtr FindTop(int pid, bool findUnshownFixture) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      uint owner;
      GetWindowThreadProcessId(h, out owner);
      if (owner != pid) return true;
      if (findUnshownFixture) {
        var title = new StringBuilder(256);
        GetWindowTextW(h, title, title.Capacity);
        if (!title.ToString().EndsWith(" — a11y fixture", StringComparison.Ordinal)) return true;
      } else if (!IsWindowVisible(h)) {
        return true;
      }
      found = h;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  public static bool ShowWithoutActivating(IntPtr h, int pid) {
    const uint noSize = 0x0001, noMove = 0x0002, noZOrder = 0x0004, noActivate = 0x0010, showWindow = 0x0040;
    uint owner;
    GetWindowThreadProcessId(h, out owner);
    return owner == pid && !IsWindowVisible(h) &&
      SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, noSize | noMove | noZOrder | noActivate | showWindow);
  }

  // The managed Framework client rejects LiveSetting in property queries, so use the native client for live regions.
  const int LiveSettingPropertyId = 30135;
  const int LiveRegionChangedEventId = 20024;
  public class LiveEvent { public double T; public string Name; public string ControlType; public int Live; }
  static readonly object Gate = new object();
  static readonly List<LiveEvent> events = new List<LiveEvent>();
  static readonly DateTime t0 = DateTime.UtcNow;
  static Native.IUIAutomation native;
  static Native.IUIAutomationElement nativeRoot;
  static LiveEvents handler;

  [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
  public sealed class LiveEvents : Native.IUIAutomationEventHandler {
    public void HandleAutomationEvent(Native.IUIAutomationElement sender, int eventId) {
      var ev = new LiveEvent();
      ev.T = (DateTime.UtcNow - t0).TotalSeconds;
      try { ev.Name = sender.CurrentName; ev.ControlType = sender.CurrentLocalizedControlType; object v = sender.GetCurrentPropertyValue(LiveSettingPropertyId); ev.Live = v is int ? (int)v : -1; }
      catch (Exception x) { ev.Name = "<error " + x.GetType().Name + ">"; }
      lock (Gate) { events.Add(ev); }
    }
  }

  public static void Subscribe(IntPtr hwnd) {
    native = new Native.CUIAutomationClass();
    nativeRoot = native.ElementFromHandle(hwnd);
    handler = new LiveEvents();
    native.AddAutomationEventHandler(LiveRegionChangedEventId, nativeRoot, Native.TreeScope.TreeScope_Subtree, null, handler);
  }
  public static int PoliteLiveRegionCount() {
    var polite = native.CreatePropertyCondition(LiveSettingPropertyId, 1);
    return nativeRoot.FindAll(Native.TreeScope.TreeScope_Descendants, polite).Length;
  }
  public static void Unsubscribe() { if (handler != null) native.RemoveAutomationEventHandler(LiveRegionChangedEventId, nativeRoot, handler); }
  public static LiveEvent[] Events() { lock (Gate) { return events.ToArray(); } }

  public class Info {
    public string Name; public string ControlType; public string Patterns; public bool Offscreen;
    public bool Focusable; public string Rect; public int Depth; public string Culture;
  }
  public static List<Info> Dump(AutomationElement root, int maxDepth) {
    var list = new List<Info>();
    Walk(TreeWalker.RawViewWalker, root, 0, maxDepth, list);
    return list;
  }
  static void Walk(TreeWalker w, AutomationElement e, int depth, int maxDepth, List<Info> list) {
    if (e == null || depth > maxDepth) return;
    var i = new Info();
    try {
      var c = e.Current;
      i.Name = c.Name; i.ControlType = c.ControlType.ProgrammaticName.Replace("ControlType.", "");
      i.Offscreen = c.IsOffscreen; i.Focusable = c.IsKeyboardFocusable; i.Depth = depth;
      var r = c.BoundingRectangle; i.Rect = r.IsEmpty ? "" : string.Format("{0:0},{1:0},{2:0},{3:0}", r.X, r.Y, r.Width, r.Height);
      var names = new List<string>(); foreach (var p in e.GetSupportedPatterns()) names.Add(p.ProgrammaticName.Replace("PatternIdentifiers.Pattern", ""));
      i.Patterns = string.Join(",", names.ToArray());
      object cu = e.GetCurrentPropertyValue(AutomationElement.CultureProperty); i.Culture = cu == null ? "" : cu.ToString();
    } catch (Exception x) { i.Name = "<error " + x.GetType().Name + ">"; }
    list.Add(i);
    AutomationElement child = null;
    try { child = w.GetFirstChild(e); } catch { }
    while (child != null) {
      Walk(w, child, depth + 1, maxDepth, list);
      try { child = w.GetNextSibling(child); } catch { child = null; }
    }
  }

  public static AutomationElement Find(AutomationElement root, ControlType type, string name) {
    var cond = new AndCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, type), new PropertyCondition(AutomationElement.NameProperty, name));
    return root.FindFirst(TreeScope.Descendants, cond);
  }
  public static AutomationElementCollection Children(AutomationElement e, ControlType type) {
    return e.FindAll(TreeScope.Children, new PropertyCondition(AutomationElement.ControlTypeProperty, type));
  }
}
'@

$checks = [ordered]@{}
function C($id, [bool]$ok, $detail) { $checks[$id] = [ordered]@{ ok = $ok; detail = "$detail" }; P ("CHECK {0} {1} {2}" -f $id, ($(if ($ok) { 'PASS' } else { 'FAIL' })), $detail) }
function Wait-Until([scriptblock]$cond, [int]$ms = 5000) { $d = (Get-Date).AddMilliseconds($ms); while ((Get-Date) -lt $d) { if (& $cond) { return $true }; Start-Sleep -Milliseconds 200 }; return [bool](& $cond) }
function Save-Tree($root, $name) { [G4Uia]::Dump($root, 12) | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $Out "tree-$name.json") }
function Test-FixtureAnnouncements($events) {
  $announced = @($events | Where-Object { $_.Name -like '*yeni mesaj gönderdi*' })
  # The announcement node alternates one trailing ZWSP to make repeated messages observable.
  $expected = @(
    'Ece yeni mesaj gönderdi: Yeni fixture mesajı 0',
    ('Leyla yeni mesaj gönderdi: رسالة جديدة 1' + [char]0x200B),
    'Ali yeni mesaj gönderdi: New fixture message 2'
  )
  $counts = @($expected | ForEach-Object {
    $label = $_
    @($announced | Where-Object { $_.Live -eq 1 -and [string]::Equals($_.Name, $label, [StringComparison]::Ordinal) }).Count
  })
  return @{
    Ok = $announced.Count -eq $expected.Count -and ($counts -join ',') -eq '1,1,1'
    Detail = "LiveRegionChanged events=$($events.Count), fixture counts=$($counts -join ',')"
  }
}
$T = [System.Windows.Automation.ControlType]

$env:BRIDGE_LOCALE = 'tr'   # deterministic labels (the client's default is Turkish too)
$fixtureLog = Join-Path $Out 'fixture.log'
$args2 = @($ExeArgs)
if ($Profile -eq 'client-fixture') { $args2 += @('--log', "`"$fixtureLog`"", '--arrivals', '3', '--arrival-every', '5', '--exit-after', '120') }
if ($NoActivate) { $args2 += '--no-activate' }
if ($Profile -eq 'spike') { $args2 += @('--exit-after', '120') }
$start = @{ FilePath = $Exe; PassThru = $true; RedirectStandardError = (Join-Path $Out 'app.stderr.log'); RedirectStandardOutput = (Join-Path $Out 'app.stdout.log') }
if ($NoActivate) { $start.WindowStyle = 'Hidden' }
if ($args2.Count) { $start.ArgumentList = $args2 }
$p = Start-Process @start
P "APP_PID $($p.Id)"
$h = [IntPtr]::Zero
[void](Wait-Until { $script:h = [G4Uia]::FindTop($p.Id, [bool]$NoActivate); $script:h -ne [IntPtr]::Zero } 30000)
C 'window_found' ($h -ne [IntPtr]::Zero) "hwnd=$h"
if ($NoActivate -and $h -ne [IntPtr]::Zero) {
  $reportedFlag = Select-String -LiteralPath $fixtureLog -SimpleMatch "pid=$($p.Id) no_activate=true" -Quiet
  $shown = $reportedFlag -and ![G4Uia]::IsForegroundProcess($p.Id) -and [G4Uia]::ShowWithoutActivating($h, $p.Id)
  C 'window_shown_without_activation' ($shown -and [G4Uia]::IsWindowVisible($h) -and ![G4Uia]::IsForegroundProcess($p.Id)) 'Fixture-owned HWND has been shown without being made foreground'
}
if ($h -eq [IntPtr]::Zero -or ($NoActivate -and !$checks['window_shown_without_activation'].ok)) {
  Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  $checks | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $Out 'checks.json'); P 'PROBE_EXIT=1'; exit 1
}
$root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
[G4Uia]::Subscribe($h)
P "WINDOW name=$($root.Current.Name)"

# The AccessKit tree is served on the first UIA request; wait for the composer to appear.
$composer = $null
[void](Wait-Until { $script:composer = [G4Uia]::Find($root, $T::Edit, 'Mesaj'); $null -ne $script:composer } 20000)
Save-Tree $root 'initial'
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
C 'elements_exposed' ($all.Count -ge 5) "descendants=$($all.Count)"

# Composer: editable text control with value and text patterns, operable through UIA.
C 'composer_is_edit' ($null -ne $composer) 'Edit named "Mesaj"'
if ($composer) {
  $vp = $null; $hasValue = $composer.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)
  C 'composer_value_pattern' ($hasValue -and -not $vp.Current.IsReadOnly) "ValuePattern=$hasValue readOnly=$(if ($vp) { $vp.Current.IsReadOnly })"
  $tp = $null; $hasText = $composer.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)
  C 'composer_text_pattern' $hasText "TextPattern=$hasText"
  if ($hasValue) {
    try { $vp.SetValue($ProbeText) } catch { P "SETVALUE_ERROR $_" }
    $ok = Wait-Until { $vp.Current.Value -eq $ProbeText } 4000
    C 'composer_setvalue_roundtrip' $ok "value_len=$($vp.Current.Value.Length) want_len=$($ProbeText.Length)"
    if ($hasText) {
      $docText = try { $tp.DocumentRange.GetText(-1) } catch { "<error $_>" }
      C 'composer_text_matches_value' ($docText -eq $ProbeText) "text_len=$($docText.Length)"
      $sel = try { @($tp.GetSelection()).Count } catch { -1 }
      C 'composer_selection_exposed' ($sel -ge 1) "selection_ranges=$sel"
    }
  }
}

$messages = [G4Uia]::Find($root, $T::List, 'Mesajlar')
C 'message_list' ($null -ne $messages) 'List named "Mesajlar"'

if ($Profile -eq 'spike') {
  $before = if ($messages) { [G4Uia]::Children($messages, $T::ListItem).Count } else { 0 }
  $send = [G4Uia]::Find($root, $T::Button, 'Gönder')
  C 'send_button' ($null -ne $send) 'Button "Gönder"'
  if ($send) {
    $ip = $null
    if ($send.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke() }
    $grew = Wait-Until { [G4Uia]::Children($messages, $T::ListItem).Count -gt $before } 4000
    $after = [G4Uia]::Children($messages, $T::ListItem).Count
    $lastName = if ($after) { [G4Uia]::Children($messages, $T::ListItem)[$after - 1].Current.Name } else { '' }
    C 'invoke_send_appends_message' ($grew -and $lastName.Contains($ProbeText)) "items $before -> $after; last item contains probe text=$($lastName.Contains($ProbeText))"
  }
}

if ($Profile -eq 'client-fixture') {
  $channels = [G4Uia]::Find($root, $T::List, 'Kanallar')
  $items = if ($channels) { @([G4Uia]::Children($channels, $T::ListItem)) } else { @() }
  $names = @($items | ForEach-Object { $_.Current.Name })
  C 'channel_list' ($names -contains '#genel' -and $names -contains '#duyurular') "items=$($names -join '|')"
  $genel = $items | Where-Object { $_.Current.Name -eq '#genel' } | Select-Object -First 1
  $sp = $null
  $selOk = $genel -and $genel.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp) -and $sp.Current.IsSelected
  C 'channel_selected_state' ([bool]$selOk) 'SelectionItem.IsSelected on #genel'
  $rows = if ($messages) { @([G4Uia]::Children($messages, $T::ListItem)) } else { @() }
  $rowNames = @($rows | ForEach-Object { $_.Current.Name })
  C 'message_items' ($rowNames.Count -ge 5 -and ($rowNames | Where-Object { $_ -like 'Ece: #0 G*' })) "items=$($rowNames.Count)"
  C 'rtl_message_exposed' ([bool]($rowNames | Where-Object { $_ -match '[\u0600-\u06FF]' })) 'an Arabic row is exposed by name'
  $firstRow = $rows | Where-Object { $_.Current.Name -like 'Ece: #0 G*' } | Select-Object -First 1
  $scrollPattern = $null
  $scrolled = $false
  if ($firstRow -and $firstRow.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollPattern)) {
    $scrollPattern.ScrollIntoView()
    $scrolled = $true
  }
  C 'message_scroll_into_view' $scrolled 'UIA ScrollItemPattern on the first fixture message'
  $politeCount = [G4Uia]::PoliteLiveRegionCount()
  C 'polite_live_regions' ($politeCount -ge 2) "elements with LiveSetting=Polite: $politeCount"

  # Incoming messages from other users arrive every 5 s after the history (fixture); each must raise LiveRegionChanged.
  Start-Sleep -Seconds $LiveSeconds
  $announcements = Test-FixtureAnnouncements @([G4Uia]::Events())
  C 'live_announcements' $announcements.Ok $announcements.Detail
  Save-Tree $root 'after-arrivals'

  # Operability of the channel list: select #duyurular through UIA, the client loads that channel's history.
  $duy = $items | Where-Object { $_.Current.Name -eq '#duyurular' } | Select-Object -First 1
  if ($duy) {
    $ip = $null; $sp2 = $null
    if ($duy.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); $how = 'Invoke' }
    elseif ($duy.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp2)) { $sp2.Select(); $how = 'Select' }
    else { $how = 'none' }
    $switched = Wait-Until { (Get-Content $fixtureLog -ErrorAction SilentlyContinue | Select-String 'cmd LoadHistory older=False').Count -ge 2 } 5000
    C 'channel_activation' $switched "pattern=$how; second LoadHistory seen in fixture log=$switched"
  } else { C 'channel_activation' $false 'no #duyurular item' }
}

$ev = @([G4Uia]::Events())
$ev | ConvertTo-Json -Depth 3 | Set-Content -Encoding utf8 (Join-Path $Out 'events.json')
Save-Tree $root 'final'
[G4Uia]::Unsubscribe()
if ($NoActivate) { C 'fixture_not_foreground' (![G4Uia]::IsForegroundProcess($p.Id)) 'Final foreground window belongs to another process' }
Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
$checks | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $Out 'checks.json')
$failed = @($checks.Values | Where-Object { -not $_.ok }).Count
P "PROBE_DONE checks=$($checks.Count) failed=$failed"
P "PROBE_EXIT=$([int]($failed -gt 0))"
exit ([int]($failed -gt 0))
