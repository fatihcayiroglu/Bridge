#!/usr/bin/env bash
# G2 live run in ONE WSL session (the dev node dies with the wsl.exe call that started it):
# start the disposable dev server, run bridge-net's live_messaging and live_server suites against
# it, always stop it. Caller holds continuation/LOCKS/devserver-G2.lock.
# Usage (from Windows): wsl.exe -d <distro> -u root -- bash .../devserver/g2-live-messaging.sh
set -uo pipefail
D=$(cd "$(dirname "$0")" && pwd)
bash "$D/up.sh" stop
if ! BRIDGE_DEV_WAIT=${BRIDGE_DEV_WAIT:-360} bash "$D/up.sh" start; then
  echo "LIVE_SETUP_FAILED"; bash "$D/up.sh" stop; exit 1
fi
export BRIDGE_DEV_URL=http://127.0.0.1:${BRIDGE_DEV_PORT:-3901}
echo "=== live_messaging ($(date -u +%FT%TZ))"
bash "$D/bridge-net-cargo.sh" test --offline --locked -p bridge-net --test live_messaging -- --nocapture --test-threads=1
m=$?
echo "=== live_server ($(date -u +%FT%TZ))"
bash "$D/bridge-net-cargo.sh" test --offline --locked -p bridge-net --test live_server -- --test-threads=1
s=$?
bash "$D/up.sh" stop
echo "LIVE_MESSAGING_EXIT=$m LIVE_SERVER_EXIT=$s"
[ "$m" -eq 0 ] && [ "$s" -eq 0 ]
