here=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/desktop-bench
node_bin=/root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64/bin/node
"$node_bin" "$here/reparse.mjs" /opt/bridge-desktop-bench/results/$1
"$node_bin" "$here/summarize-gpu.mjs" /opt/bridge-desktop-bench/results/$1 /mnt/d/bridge-desktop-bench/results/$1/gpu.csv
