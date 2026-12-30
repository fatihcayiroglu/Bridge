#!/usr/bin/env bash
# One disposable Bridge node on macOS for the native client's live tests, as up.sh does in WSL.
# Needs `npm ci` and `npm run build` in server/, and PostgreSQL and Redis from Homebrew.
# Usage: up-macos.sh start|stop. BRIDGE_DEV_RUN (default: a folder in TMPDIR) is deleted by `stop`.
set -euo pipefail
SERVER=$(cd "$(dirname "$0")/../../../server" && pwd)
RUN=${BRIDGE_DEV_RUN:-${TMPDIR:-/tmp}/bridge-live-lab}
PORT=${BRIDGE_DEV_PORT:-3901} PGPORT=${BRIDGE_DEV_PGPORT:-55532} REDISPORT=${BRIDGE_DEV_REDISPORT:-56479}
PG_BIN=${PG_BIN:-$(brew --prefix postgresql@18)/bin}
export LC_ALL=C

stop() {
  # Only what this script started and is still what it was.
  if [ -f "$RUN/node.pid" ] && ps -o command= -p "$(cat "$RUN/node.pid")" 2>/dev/null | grep -q 'dist/index.js'; then
    kill "$(cat "$RUN/node.pid")" || true
  fi
  if [ -f "$RUN/redis.pid" ] && ps -o command= -p "$(cat "$RUN/redis.pid")" 2>/dev/null | grep -q redis-server; then
    kill "$(cat "$RUN/redis.pid")" || true
  fi
  if [ -d "$RUN/pg" ]; then "$PG_BIN/pg_ctl" -D "$RUN/pg" -m fast -w stop > /dev/null 2>&1 || true; fi
  if [ -f "$RUN/bridge-live-lab" ]; then rm -rf "$RUN"; fi
  echo stopped
}

case "${1:-start}" in
  stop) stop; exit 0 ;;
  start) ;;
  *) echo "usage: up-macos.sh start|stop"; exit 2 ;;
esac

[ ! -e "$RUN" ] || { echo "$RUN exists; run: up-macos.sh stop"; exit 1; }
for p in "$PORT" "$PGPORT" "$REDISPORT"; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN > /dev/null; then echo "port $p is in use"; exit 1; fi
done
[ -f "$SERVER/dist/index.js" ] || { echo "no server build: npm run build in server/"; exit 1; }
mkdir -p "$RUN/uploads"
touch "$RUN/bridge-live-lab"
"$PG_BIN/initdb" -D "$RUN/pg" -U bridge -A trust --no-sync > "$RUN/initdb.log"
"$PG_BIN/pg_ctl" -D "$RUN/pg" -l "$RUN/pg.log" -w start \
  -o "-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" > /dev/null
"$PG_BIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U bridge bridge_live
redis-server --port "$REDISPORT" --bind 127.0.0.1 --save '' --appendonly no --daemonize yes \
  --pidfile "$RUN/redis.pid" --logfile "$RUN/redis.log" > /dev/null

export NODE_ENV=production HOST=127.0.0.1 PORT="$PORT" INSTANCE_ID=live-lab LOG_LEVEL=info
export DATABASE_URL="postgresql://bridge@127.0.0.1:$PGPORT/bridge_live"
export REDIS_URL="redis://127.0.0.1:$REDISPORT"
# Secrets of this one run: nothing outside of it knows them.
secret() { openssl rand -hex 32; }
JWT_SECRET=$(secret) REFRESH_SECRET=$(secret) AP_ENCRYPTION_KEY=$(secret)
FEDERATION_SECRET=$(secret) METRICS_SECRET=$(secret)
export JWT_SECRET REFRESH_SECRET AP_ENCRYPTION_KEY FEDERATION_SECRET METRICS_SECRET
export BRIDGE_UPLOAD_ROOT="$RUN/uploads" BASE_URL="http://localhost:$PORT" INSTANCE_URL="http://localhost:$PORT"
# Both names of this Mac: from one that is not here the page comes, but its scripts are refused. Passkeys belong to localhost.
export ALLOWED_ORIGINS="http://localhost:$PORT,http://127.0.0.1:$PORT" WEBAUTHN_RP_ID=localhost WEBAUTHN_ORIGIN="http://localhost:$PORT"
# Two clients that never pause read more events in a minute than a person may.
export RL_SERVER_EVENTS_MAX=1000
export RL_REGISTER_MAX=10000 MAX_REG_PER_HOUR=10000 RL_LOGIN_MAX=1000 MEDIASOUP_LISTEN_IP=127.0.0.1
cd "$SERVER"
if ! { node dist/db/postgres/index.js && node dist/db/migrate-postgres.js up; } > "$RUN/migrate.log" 2>&1; then
  tail -30 "$RUN/migrate.log"; stop; exit 1
fi
nohup node dist/index.js > "$RUN/node.log" 2>&1 &
echo $! > "$RUN/node.pid"
for _ in $(seq 120); do
  if curl -fsS "http://127.0.0.1:$PORT/api/v1/health/live" > /dev/null 2>&1; then
    echo "Bridge is up: http://localhost:$PORT"; exit 0
  fi
  kill -0 "$(cat "$RUN/node.pid")" 2>/dev/null || break
  sleep 0.5
done
tail -40 "$RUN/node.log"; stop; exit 1
