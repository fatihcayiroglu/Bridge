# Builds the Windows package twice and takes it through install, upgrade, start and uninstall.
# It really installs Bridge for the current user, so it runs only on a machine made for tests (CI).
# The app is the test program of shell/tests/update_flow.rs, which writes down that it was started.
#
# usage: test-msi.ps1 -Launcher <bridge-launcher.exe> -App <update_flow test exe>
param([Parameter(Mandatory)] [string] $Launcher, [Parameter(Mandatory)] [string] $App)
$ErrorActionPreference = 'Stop'
if ($env:CI -ne 'true') { throw 'This installs and removes Bridge for the current user; it runs in CI only.' }

$work = Join-Path ([IO.Path]::GetTempPath()) "bridge-msi-$PID"
$source = New-Item -ItemType Directory (Join-Path $work 'source')
Copy-Item $Launcher (Join-Path $source 'bridge-launcher.exe')
Copy-Item $App (Join-Path $source 'bridge-gpui.exe')
$installed = Join-Path $env:LOCALAPPDATA 'Programs\Bridge'
$env:UPDATE_FLOW_LOG = Join-Path $work 'started.log'
$env:UPDATE_FLOW_HEALTHY = '1'

function Assert-That([bool] $Condition, [string] $What) {
    if (-not $Condition) { throw "FAILED: $What" }
    Write-Host "ok: $What"
}

function Build-Package([string] $Version) {
    $msi = Join-Path $work "Bridge-$Version.msi"
    wix build (Join-Path $PSScriptRoot 'bridge.wxs') -d "Version=$Version" -d "SourceDir=$source" -o $msi | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "wix build $Version failed" }
    $msi
}

function Invoke-Installer([string] $Action, [string] $Msi) {
    $log = Join-Path $work 'msi.log'
    $run = Start-Process msiexec.exe -Wait -PassThru -ArgumentList $Action, "`"$Msi`"", '/qn', '/norestart', '/l*v', "`"$log`""
    if ($run.ExitCode -ne 0) { Get-Content $log -Tail 60 | Write-Host }
    $run.ExitCode
}

# Through the command that a bridge:// link runs, and as the app sees it.
function Start-Bridge {
    $before = if (Test-Path $env:UPDATE_FLOW_LOG) { @(Get-Content $env:UPDATE_FLOW_LOG).Count } else { 0 }
    Start-Process (Join-Path $installed 'bridge-launcher.exe') -ArgumentList '--exact', 'app_process' -Wait
    foreach ($i in 1..100) {
        if (Test-Path $env:UPDATE_FLOW_LOG) {
            $lines = @(Get-Content $env:UPDATE_FLOW_LOG)
            if ($lines.Count -gt $before) { Start-Sleep -Milliseconds 300; return $lines[$before] }
        }
        Start-Sleep -Milliseconds 100
    }
    throw 'the app did not start'
}

$first = Build-Package '1.0.0'
$second = Build-Package '1.1.0'

Assert-That ((Invoke-Installer '/i' $first) -eq 0) 'install 1.0.0'
Assert-That ((Start-Bridge) -eq '1.0.0') '1.0.0 starts'
$command = (Get-Item 'HKCU:\Software\Classes\bridge\shell\open\command').GetValue('')
Assert-That ($command -eq "`"$installed\bridge-launcher.exe`" `"%1`"") 'links open the launcher'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Bridge.lnk'
Assert-That (Test-Path $shortcut) 'start menu entry'

Assert-That ((Invoke-Installer '/i' $second) -eq 0) 'upgrade to 1.1.0'
Assert-That ((Start-Bridge) -eq '1.1.0') '1.1.0 starts'
Assert-That (-not (Test-Path (Join-Path $installed 'versions\1.0.0'))) '1.0.0 is gone'
Assert-That ((Invoke-Installer '/i' $first) -ne 0) 'an older package is refused'
Assert-That ((Start-Bridge) -eq '1.1.0') '1.1.0 still starts'

# What an update of the app itself leaves: a version this package never heard of.
$own = New-Item -ItemType Directory (Join-Path $installed 'versions\1.2.0')
Copy-Item $App (Join-Path $own 'bridge-gpui.exe')
$init = Start-Process (Join-Path $installed 'bridge-launcher.exe') -ArgumentList '--bridge-shell-init', '1.2.0', 'bridge-gpui.exe' -Wait -PassThru
Assert-That ($init.ExitCode -eq 0) 'the app updates itself to 1.2.0'
Assert-That ((Start-Bridge) -eq '1.2.0') '1.2.0 starts'

Assert-That ((Invoke-Installer '/x' $second) -eq 0) 'uninstall'
Assert-That (-not (Test-Path $installed)) 'nothing is left in the install folder'
Assert-That (-not (Test-Path 'HKCU:\Software\Classes\bridge')) 'the link type is gone'
Assert-That (-not (Test-Path $shortcut)) 'the start menu entry is gone'
Write-Host 'MSI: all steps passed'
