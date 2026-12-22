D=/var/tmp/bridge-native-frozen.fzcwgxUB/window-evidence/atspi
python3 -c "
import json; d=json.load(open('$D/atspi-evidence.json'))
print('classification', d['classification'], '| probes', d.get('keyboard_probe_attempts'), '| backend', d.get('backend'))
print('message', d.get('message'))
print('steps', [s['step'] for s in d['steps']])
"
sha256sum $D/atspi-evidence.json
mkdir -p /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/.evren-handoff/codex-20261122/continuation/evren-takeover/gpui-native-window-evidence-20261202h
cp $D/atspi-evidence.json $D/app.log /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/.evren-handoff/codex-20261122/continuation/evren-takeover/gpui-native-window-evidence-20261202h/
