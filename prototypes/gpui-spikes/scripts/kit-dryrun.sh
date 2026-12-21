#!/usr/bin/env bash
# Dry-run staged kit packages from D: inside WSL (results -> logs/kit-dryrun/)
source "$(dirname "$0")/env.sh"
KIT=/mnt/d/bridge-linux-live-kit/spikes
export KIT_RESULTS=/tmp/kit-results; rm -rf $KIT_RESULTS; mkdir -p $KIT_RESULTS
for s in ${SPIKES:-native-mediasoup gpui-text-field}; do
  echo "=== $s"
  if [ "$s" != native-mediasoup ]; then
    export KIT_DESKTOP_USER=fatih KIT_RUNTIME_DIR=/mnt/wslg/runtime-dir VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json
  fi
  bash $KIT/$s/run.sh; echo "run.sh exit=$?"
done
mkdir -p $SPIKES_WIN/logs/kit-dryrun; cp -r $KIT_RESULTS/spikes/* $SPIKES_WIN/logs/kit-dryrun/   # merge, never delete earlier evidence
