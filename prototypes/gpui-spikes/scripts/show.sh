#!/usr/bin/env bash
# usage: show.sh <cmd...> — run an arbitrary read-only command in WSL with the spikes env
source "$(dirname "$0")/env.sh"
eval "$@"
