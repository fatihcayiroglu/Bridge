#!/usr/bin/env bash
# Restore the Linux Electron 42.11.18 runtime from the verified cleanup archive (no download).
set -euo pipefail
archive=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/.evren-handoff/codex-20261122/continuation/evren-takeover/disk-cleanup-20261130/legacy/unique-dependency-files.tar.gz
dst=/root/bridge-desktop-bench/electron-linux
prefix=var/tmp/bridge-linux-desktop.S1qltnLw/app/node_modules/electron/dist
if [[ ! -x $dst/electron ]]; then
  rm -rf "$dst"; mkdir -p "$dst"
  tar -xzf "$archive" -C "$dst" --strip-components=7 "$prefix"
fi
cat "$dst/version"; echo
sha256sum "$dst/electron"
"$dst/electron" --version 2>/dev/null || true
