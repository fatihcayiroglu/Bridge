# Runs ON bridge-windows-vm as a one-shot SYSTEM scheduled task (registered by vm-start-build.ps1). Workstream G4.
# Unpacks a source tarball sent with send-to-windows-vm.ps1 and builds release binaries with the VM's existing toolchain
# (C:\rust, VS Build Tools; installed 2026-12-10). Output and logs stay under C:\bridge-g4. Nothing outside it changes.
#   -Archive  C:\bridge-g4\<tgz>   -Stamp  <id>   -Workspace  <dir inside the archive with the Cargo workspace>
#   -Packages bridge-a11y-spike[,..]  -Examples a11y_fixture[,..]
param([Parameter(Mandatory)][string]$Archive, [Parameter(Mandatory)][string]$Stamp, [Parameter(Mandatory)][string]$Workspace,
      [string]$Packages = '', [string]$Examples = '')
$ErrorActionPreference = 'Continue'
$B = 'C:\bridge-g4'; $S = "$B\src-$Stamp"; $L = "$B\build-$Stamp.log"
function W($m) { "$(Get-Date -Format o) $m" | Add-Content -Encoding utf8 $L }
W "BUILD_START archive=$Archive sha256=$((Get-FileHash $Archive).Hash)"
$env:RUSTUP_HOME = 'C:\rust\rustup'; $env:CARGO_HOME = 'C:\rust\cargo'; $env:CARGO_TARGET_DIR = "$B\target"
$env:Path = "C:\rust\cargo\bin;$env:Path"
Remove-Item $S -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force $S | Out-Null
& tar.exe -xzf $Archive -C $S; W "UNPACK_EXIT=$LASTEXITCODE files=$((Get-ChildItem $S -Recurse -File).Count)"
W "RUSTC $(& rustc --version) / $(& cargo --version)"
Push-Location "$S\$Workspace"
$cargoArgs = @('build', '--release', '--locked', '--color', 'never')
foreach ($p in ($Packages -split ',' | Where-Object { $_ })) { $cargoArgs += @('-p', $p) }
foreach ($e in ($Examples -split ',' | Where-Object { $_ })) { $cargoArgs += @('--example', $e) }
W "CARGO $($cargoArgs -join ' ')"
$t0 = Get-Date
& cargo @cargoArgs *> "$B\cargo-$Stamp.log"
$rc = $LASTEXITCODE
Pop-Location
W ("BUILD_EXIT={0} seconds={1}" -f $rc, [int]((Get-Date) - $t0).TotalSeconds)
Get-ChildItem "$B\target\release", "$B\target\release\examples" -Filter '*.exe' -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -ge $t0 } |
  ForEach-Object { W ("BINARY {0} bytes={1} sha256={2}" -f $_.FullName, $_.Length, (Get-FileHash $_.FullName).Hash) }
W "BUILD_TASK_EXIT=$rc"
