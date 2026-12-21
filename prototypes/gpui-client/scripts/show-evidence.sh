D=${1:-/var/tmp/bridge-native-frozen.UV2oMCwU}/window-evidence/atspi
ls -la $D
python3 - "$D" <<'PY'
import json, sys
d=json.load(open(sys.argv[1]+'/atspi-evidence.json'))
print({k: d.get(k) for k in ('classification','backend','error','failed_step')})
for s in d.get('steps', []):
    t=s.get('tree') or {}
    def find(n, name):
        if n.get('name')==name: return n
        for c in n.get('children',[]):
            r=find(c,name)
            if r: return r
    comp=find(t,'Mesaj') or {}; msgs=find(t,'Mesajlar') or {}
    print(s['step'], '| title:', t.get('name'), '| composer focused:', comp.get('focused'), 'text:', repr(comp.get('text'))[:80], '| messages:', [c.get('name')[:60] for c in msgs.get('children',[])][-3:])
print('events:', len(d.get('events', [])), [e.get('type') for e in d.get('events', [])][-12:])
PY
echo "== app.log"; tail -30 $D/app.log | cut -c1-200
