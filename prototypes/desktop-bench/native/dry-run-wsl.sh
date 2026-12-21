#!/usr/bin/env bash
# Dry run of the packed kit inside WSL: same scripts, same payload, 1 round. WSL exposes no PCI GPUs, so only the
# software configurations are generated; the point is to prove the pipeline (unpack, detection, configs,
# sampler, runner, summaries), not to measure. Uses its own folders so WSL's benchmark evidence is untouched.
set -uo pipefail
kit=/mnt/d/bridge-linux-live-kit
export SUDO_UID=1000 KIT_BASE=/opt/kit-dryrun/bench KIT_NODE_DIR=/opt/kit-dryrun/node
export BENCH_XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir BENCH_DBUS= BENCH_INPUT=xdotool ROUNDS=1 XDG_SESSION_TYPE=wayland
cmd=${1:-all}
if [[ $cmd == all || $cmd == setup ]]; then bash "$kit/run-kit.sh" setup 2>&1 | tail -25; fi
if [[ $cmd == all || $cmd == bench ]]; then bash "$kit/run-kit.sh" bench 2>&1 | tail -40; fi
if [[ $cmd == all || $cmd == long ]]; then LONG_MIN=1 LONG_RUNS=1 bash "$kit/run-kit.sh" long 2>&1 | tail -20; fi
echo "--- files"; find /root/bridge-kit-results -maxdepth 2 | sort | head -40
