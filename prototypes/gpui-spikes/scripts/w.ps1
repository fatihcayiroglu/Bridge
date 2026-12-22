# helper: run a spikes script inside the WSL distro as root.  usage: w.ps1 <script.sh> [args...]
param([Parameter(ValueFromRemainingArguments=$true)][string[]]$rest)
$s = "/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-spikes/scripts/" + $rest[0]
$a = @()
if ($rest.Count -gt 1) { $a = $rest[1..($rest.Count-1)] }
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash $s @a
