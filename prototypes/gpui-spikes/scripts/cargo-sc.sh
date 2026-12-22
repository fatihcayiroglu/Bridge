#!/usr/bin/env bash
# cargo for the separate screencast workspace
source "$(dirname "$0")/env.sh"
mkdir -p "$SPIKES_SRC"
rsync -a --delete --exclude target --exclude logs --exclude node_modules "$SPIKES_WIN/" "$SPIKES_SRC/"
cd "$SPIKES_SRC/screencast" && exec cargo "$@"
