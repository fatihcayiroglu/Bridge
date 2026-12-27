#!/usr/bin/env bash
# Start ONE disposable Bridge dev node in WSL for GPUI-client integration tests:
# private PostgreSQL (initdb, port 55532), private Redis (56479), migrations, then
# `node dist/index.js` from the private server build made by setup.sh (port 3901).
# Env mirrors scripts/multinode/lib/cluster.mjs nodeEnv(), minus multi-node and S3.
# Usage: up.sh [start|stop|status]. State: $BRIDGE_DEV_RUN (deleted by `stop`).
# A second instance beside another one: set BRIDGE_DEV_PORT, BRIDGE_DEV_PGPORT, BRIDGE_DEV_REDISPORT
# and BRIDGE_DEV_RUN. BRIDGE_DEV_MEDIA_IP binds mediasoup to another local address, e.g. the WSL
# eth0 address so a client on the Windows host can reach the SFU over UDP (WSL NAT mode forwards
# only TCP to the host's localhost); that address is on the host-only virtual switch. BRIDGE_DEV_HOST
# does the same for the HTTP/WebSocket listener when localhost forwarding is unavailable.
set -euo pipefail
DST=${DEVSERVER_DIR:-/mnt/d/bridge-build/gpui/devserver}
RUN=${BRIDGE_DEV_RUN:-/root/gpui-client-devserver}   # pg data must be on a Linux fs (permissions)
SERVER=$DST/repo/server
export PATH=/root/gpui-spikes/node/bin:$PATH
PG_BIN=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)
HTTP_HOST=${BRIDGE_DEV_HOST:-127.0.0.1}
PGPORT=${BRIDGE_DEV_PGPORT:-55532} REDISPORT=${BRIDGE_DEV_REDISPORT:-56479} PORT=${BRIDGE_DEV_PORT:-3901}
DBURL="postgresql://bridge:gpui_dev_pg@127.0.0.1:$PGPORT/bridge_gpui"

stop() {
  # Kill only if the pidfile still names our node (pid-reuse guard): cmdline must match.
  if [ -f $RUN/node.pid ]; then
    local npid; npid=$(cat $RUN/node.pid)
    if [ -n "$npid" ] && grep -qa "dist/index.js" /proc/$npid/cmdline 2>/dev/null; then kill "$npid" 2>/dev/null || true; fi
  fi
  [ -f $RUN/redis.pid ] && kill "$(cat $RUN/redis.pid)" 2>/dev/null || true
  [ -d $RUN/pg/data ] && runuser -u postgres -- $PG_BIN/pg_ctl -D $RUN/pg/data -m fast -w stop 2>/dev/null || true
  rm -rf $RUN
  echo stopped
}

case "${1:-start}" in
  stop) stop; exit 0 ;;
  status) for p in $PGPORT $REDISPORT $PORT; do ss -ltn "sport = :$p" | grep -q LISTEN && echo "$p up" || echo "$p down"; done; exit 0 ;;
esac

for p in $PGPORT $REDISPORT $PORT; do
  if ss -ltn "sport = :$p" | grep -q LISTEN; then echo "port $p already in use; refusing to attach (run: up.sh stop)"; exit 1; fi
done
[ -f $SERVER/dist/index.js ] || { echo "no server build; run setup.sh"; exit 1; }
# Ownership guard (parallel instances): never rm -rf a run dir whose node is still live
# (e.g. same RUN with a different port env). The port check above covers same-port races;
# this covers same-RUN/different-port ones.
if [ -f $RUN/node.pid ]; then
  npid=$(cat $RUN/node.pid)
  if [ -n "$npid" ] && kill -0 "$npid" 2>/dev/null && grep -qa "dist/index.js" /proc/$npid/cmdline 2>/dev/null; then
    echo "devserver already running under $RUN (pid $npid); refusing to overwrite (run: up.sh stop)"; exit 1
  fi
fi
rm -rf $RUN; mkdir -p $RUN/pg $RUN/uploads $RUN/logs
chown -R postgres: $RUN/pg
echo gpui_dev_pg > $RUN/pg/pw; chown postgres: $RUN/pg/pw
runuser -u postgres -- env LC_ALL=C $PG_BIN/initdb -D $RUN/pg/data -U bridge --pwfile $RUN/pg/pw -A scram-sha-256 --no-sync > $RUN/logs/initdb.log
printf "port = %s\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '%s'\nmax_connections = 100\n" $PGPORT $RUN/pg >> $RUN/pg/data/postgresql.conf
runuser -u postgres -- $PG_BIN/pg_ctl -D $RUN/pg/data -l $RUN/pg/postgres.log -w start > /dev/null
PGPASSWORD=gpui_dev_pg psql -h 127.0.0.1 -p $PGPORT -U bridge -d postgres -qc 'CREATE DATABASE bridge_gpui'
redis-server --port $REDISPORT --bind 127.0.0.1 --save '' --appendonly no --daemonize yes --pidfile $RUN/redis.pid --logfile $RUN/logs/redis.log

cat > $RUN/env <<ENV
NODE_ENV=production
HOST=$HTTP_HOST
PORT=$PORT
INSTANCE_ID=gpui-dev
DATABASE_URL=$DBURL
REDIS_URL=redis://127.0.0.1:$REDISPORT
JWT_SECRET=gpui-dev-harness-jwt-secret-0123456789abcdef0123
REFRESH_SECRET=gpui-dev-harness-refresh-secret-0123456789abcd
AP_ENCRYPTION_KEY=$(printf '0%.0s' {1..64})
FEDERATION_SECRET=gpui-dev-harness-federation-secret-0123456789
METRICS_SECRET=gpui-dev-metrics-secret
BRIDGE_UPLOAD_ROOT=$RUN/uploads
BASE_URL=http://localhost:$PORT
INSTANCE_URL=http://localhost:$PORT
ALLOWED_ORIGINS=http://localhost:$PORT,http://$HTTP_HOST:$PORT
WEBAUTHN_RP_ID=localhost
WEBAUTHN_ORIGIN=http://localhost:$PORT
LOG_LEVEL=info
RL_REGISTER_MAX=10000
MAX_REG_PER_HOUR=10000
RL_LOGIN_MAX=1000
MEDIASOUP_LISTEN_IP=${BRIDGE_DEV_MEDIA_IP:-127.0.0.1}
ENV
set -a; . $RUN/env; set +a
( cd $SERVER && node dist/db/postgres/index.js && node dist/db/migrate-postgres.js up ) > $RUN/logs/migrate.log 2>&1 || { echo "migration failed:"; tail -30 $RUN/logs/migrate.log; stop; exit 1; }
# The wrapper bash writes its OWN pid, then execs node — pidfile == node pid exactly.
# (The old `setsid ... & echo $!` recorded a wrapper pid: stop then killed nothing and
# orphaned the node on every shutdown, the 467-vs-472 mismatch in the G6/G8 ledgers.)
( cd $SERVER && setsid bash -c 'echo $$ > "$1"; exec node dist/index.js' _ "$RUN/node.pid" >> $RUN/logs/node.log 2>&1 & )
# The wrapper writes the pidfile asynchronously; wait for it before the health loop reads it.
for i in $(seq 1 60); do [ -s $RUN/node.pid ] && break; sleep 0.5; done
for i in $(seq ${BRIDGE_DEV_WAIT:-120}); do  # 0.5 s steps
  curl -fsS "http://$HTTP_HOST:$PORT/api/v1/health/live" > /dev/null 2>&1 && { echo "Bridge dev node up: http://$HTTP_HOST:$PORT (pid $(cat $RUN/node.pid))"; exit 0; }
  kill -0 "$(cat $RUN/node.pid)" 2>/dev/null || { echo "node exited:"; tail -40 $RUN/logs/node.log; stop; exit 1; }
  sleep 0.5
done
echo "node not healthy in $(( ${BRIDGE_DEV_WAIT:-120} / 2 )) s"; tail -40 $RUN/logs/node.log; exit 1
