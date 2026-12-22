#!/usr/bin/env bash
# usage: cargo.sh <cargo args...>  — sync spike sources from the Windows checkout into ext4, run cargo there.
source "$(dirname "$0")/env.sh"
mkdir -p "$SPIKES_SRC"
rsync -a --delete --exclude target --exclude logs --exclude node_modules --exclude '*.log' "$SPIKES_WIN/" "$SPIKES_SRC/"
cd "$SPIKES_SRC" && exec cargo "$@"
