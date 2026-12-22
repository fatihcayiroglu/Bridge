# Send a file to bridge-windows-vm (RG BRIDGE-TEST-RG) in SHA-256-verified run-command chunks, join it on the VM, and
# verify the joined file's hash (workstream G4; same method as evren-takeover/send-windows-node-20261208d.ps1).
# Destination: C:\bridge-g4\<Name> (G4's own folder; G1's C:\bridge-desktop-bench is never touched).
# PowerShell 7 (uses [Convert]::ToHexString). Does not start, stop or reconfigure the VM.
param([Parameter(Mandatory)][string]$File, [string]$Name = (Split-Path $File -Leaf))
$ErrorActionPreference = 'Stop'
$bytes = [IO.File]::ReadAllBytes($File); $size = 180000; $n = [math]::Ceiling($bytes.Length / $size)
$tmp = Join-Path ([IO.Path]::GetTempPath()) "g4-send-$PID.ps1"; $r = 'C:\bridge-g4'
function Invoke-Vm {
  $busyWaitSeconds = @(5, 10, 20, 30, 45)
  for ($attempt = 0; ; $attempt++) {
    $output = az vm run-command invoke -g BRIDGE-TEST-RG -n bridge-windows-vm --command-id RunPowerShellScript --scripts "@$tmp" --query "value[].message" -o tsv 2>&1 | Out-String
    $code = $LASTEXITCODE
    if ($code -eq 0 -or $output -notmatch 'Run command extension execution is in progress' -or $attempt -eq $busyWaitSeconds.Count) {
      return @{ Output = $output; ExitCode = $code }
    }
    Start-Sleep -Seconds $busyWaitSeconds[$attempt]
  }
}
for ($i = 0; $i -lt $n; $i++) {
  $len = [math]::Min($size, $bytes.Length - $i * $size); $part = [byte[]]::new($len); [Array]::Copy($bytes, $i * $size, $part, 0, $len)
  $h = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($part)); $p = 'p{0:d3}' -f $i
  [IO.File]::WriteAllText($tmp, "`$d='$r\parts-$Name'; New-Item -ItemType Directory -Force `$d | Out-Null; [IO.File]::WriteAllBytes(`"`$d\$p`",[Convert]::FromBase64String('$([Convert]::ToBase64String($part))')); (Get-FileHash `"`$d\$p`").Hash")
  $result = Invoke-Vm
  if ($result.ExitCode -ne 0 -or -not $result.Output.Contains($h)) { "CHUNK_FAILED=$i $($result.Output)"; Remove-Item $tmp; exit 1 }
  '{0:HH:mm:ss} chunk {1}/{2}' -f (Get-Date), ($i + 1), $n
}
[IO.File]::WriteAllText($tmp, "`$f=[IO.File]::Create('$r\$Name'); Get-ChildItem '$r\parts-$Name' | Sort-Object Name | Select-Object -First $n | ForEach-Object { `$b=[IO.File]::ReadAllBytes(`$_.FullName); `$f.Write(`$b,0,`$b.Length) }; `$f.Close(); Remove-Item '$r\parts-$Name' -Recurse -Force; (Get-FileHash '$r\$Name').Hash")
$want = (Get-FileHash $File).Hash
$result = Invoke-Vm
if ($result.ExitCode -eq 0 -and $result.Output.Contains($want)) { "FILE_SENT=$Name sha256=$want" } else { "FILE_VERIFY_FAILED=$Name $($result.Output)"; Remove-Item $tmp; exit 1 }
Remove-Item $tmp
