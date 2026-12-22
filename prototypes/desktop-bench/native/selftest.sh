#!/usr/bin/env bash
# Offline checks of the kit scripts (run in WSL before packing): shell syntax, JS syntax, the configurations
# generated for each phase from a sample detection of this laptop, and the sampler against WSL's sysfs.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node=/root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64/bin/node
fail=0
for s in run-kit.sh sampler.sh pack-kit.sh; do bash -n "$here/$s" && echo "syntax ok $s" || fail=1; done
for j in gen-configs.mjs summarize-native.mjs ../run-benchmark-linux.mjs ../summarize-chat.mjs ../summarize-long.mjs; do
  "$node" --check "$here/$j" && echo "syntax ok $j" || fail=1
done
tmp=$(mktemp -d)
for nvdrv in nvidia nouveau; do
  cat > "$tmp/detect.json" <<EOF
{ "session": "wayland", "amd": { "vendor": "1002", "device": "1681" },
  "nv": { "vendor": "10de", "device": "28e0", "driver": "$nvdrv", "usable": true }, "lavapipeIcd": "/usr/share/vulkan/icd.d/lvp_icd.json" }
EOF
  for ph in list chat cold long power uncapped refresh; do
    n=$("$node" "$here/gen-configs.mjs" "$tmp/detect.json" "$ph" wayland | "$node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=JSON.parse(s);console.log(c.length+" "+c.map(x=>x.name).join(","))})') || fail=1
    echo "$nvdrv $ph: $n"
  done
done
echo "--- nvidia/list sample entries"
"$node" "$here/gen-configs.mjs" "$tmp/detect.json" list x11 | head -30
echo "--- sampler (3 s in WSL; most columns are empty here, which is expected)"
( sleep 3; touch "$tmp/stop" ) & bash "$here/sampler.sh" "$tmp/gpu.csv" "$tmp/stop"; cat "$tmp/gpu.csv"
rm -rf "$tmp"
exit $fail
