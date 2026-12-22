#!/usr/bin/env bash
# Build a private Linux copy of the live server/ for GPUI-client integration tests.
# Never touches the live tree: copies server/ (+ client/parser it imports) to D:, then npm ci + build there.
set -euo pipefail
REPO=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730
DST=${DEVSERVER_DIR:-/mnt/d/bridge-build/gpui/devserver}
export PATH=/root/gpui-spikes/node/bin:$PATH
export npm_config_cache=/mnt/d/bridge-build/gpui/npm-cache
mkdir -p "$DST/repo/client" "$npm_config_cache"
echo "source: $REPO (live tree), dest: $DST"
rsync -a --delete --exclude node_modules --exclude dist --exclude coverage --exclude uploads \
  --exclude '*.bak-*' --exclude '.tsbuildinfo' "$REPO/server/" "$DST/repo/server/"
rsync -a --delete "$REPO/client/parser/" "$DST/repo/client/parser/" 2>/dev/null || true
[ -f "$REPO/client/parser.ts" ] && cp "$REPO/client/parser.ts" "$DST/repo/client/"
cp "$REPO/package.json" "$DST/repo/package.json"
# server/package.json's install hook runs ../scripts/check-node-version.js (Node >= 22.19 guard).
mkdir -p "$DST/repo/scripts" && cp "$REPO/scripts/check-node-version.js" "$DST/repo/scripts/"
# `npm run build` → server/scripts/build-plugins.js → the canonical ../../scripts/build-plugins.js, which
# compiles ../plugins/*; it resolves `typescript` from server/node_modules through NODE_PATH.
cp "$REPO/scripts/build-plugins.js" "$DST/repo/scripts/"
rsync -a --delete --exclude node_modules "$REPO/plugins/" "$DST/repo/plugins/"
export NODE_PATH="$DST/repo/server/node_modules"
( cd "$REPO" && find server -path server/node_modules -prune -o -type f \( -name '*.ts' -o -name 'package*.json' \) -print0 | sort -z | xargs -0 sha256sum ) | sha256sum | awk '{print "server source fingerprint:", $1}'
cd "$DST/repo/server"
node --version
time npm ci --include=optional --no-audit --no-fund 2>&1 | tail -5
# mediasoup is an optional dependency: if its worker is missing the server silently falls back to P2P
# (`mediasoup.skip`) and SFU contracts (`sfu:get-rtp-capabilities`) vanish. Fail loudly instead.
WORKER=node_modules/mediasoup/worker/out/Release/mediasoup-worker
if [ ! -x "$WORKER" ]; then
  # Its postinstall downloads the prebuilt worker from GitHub; npm drops the package silently when that
  # fails. Retry once with the script output visible, so the cause is in the log.
  echo "mediasoup worker missing after npm ci; retrying its install script"
  MS_VER=$(node -p "require('./package-lock.json').packages['node_modules/mediasoup'].version")
  npm install --no-save --no-audit --no-fund --foreground-scripts "mediasoup@$MS_VER" 2>&1 | grep -v '^npm notice' | tail -20 || true
fi
if [ ! -x "$WORKER" ]; then
  echo "SETUP_FAILED: $WORKER missing (mediasoup not installed; the dev server would run without SFU)"
  exit 1
fi
echo "mediasoup worker: $(ls -la $WORKER)"
time npm run build 2>&1 | tail -40
ls -la dist/index.js
