#!/usr/bin/env bash
# scripts/selfhost/bridgectl.sh — upgrade, repair and uninstall a server set up by install.sh (directive 44).
#
#   bridgectl.sh status
#   bridgectl.sh upgrade            back up the database, build and start the new version, wait until it is ready;
#                                   if it is not, put the previous image back and say how to restore the backup
#   bridgectl.sh repair             check the settings and folders, recreate the containers, wait until ready
#   bridgectl.sh uninstall          stop and remove the containers and the program; the data stays
#   bridgectl.sh uninstall --delete-data --confirm "delete all bridge data"
#                                   also removes the database, uploads and backups, for good
#
# BRIDGE_DIR (default /opt/bridge) and BRIDGE_DATA_DIR (default /var/lib/bridge) say where install.sh put things.
# BRIDGE_READY_URL (default http://127.0.0.1:${PORT:-3001}/api/health/ready) and BRIDGE_READY_SECONDS (default 180)
# say what "ready" means.
set -euo pipefail

INSTALL_DIR="${BRIDGE_DIR:-/opt/bridge}"
DATA_DIR="${BRIDGE_DATA_DIR:-/var/lib/bridge}"
READY_SECONDS="${BRIDGE_READY_SECONDS:-180}"
CONFIRM_PHRASE="delete all bridge data"

say()  { printf '%s\n' "$*"; }
fail() { printf 'bridgectl: %s\n' "$*" >&2; exit 1; }

compose() { docker compose --project-directory "$INSTALL_DIR" -f "$INSTALL_DIR/docker-compose.yml" "$@"; }

env_value() {
  local key="$1"
  [ -f "$INSTALL_DIR/.env" ] || return 0
  sed -n "s/^${key}=//p" "$INSTALL_DIR/.env" | tail -n 1 | tr -d '"'"'"
}

ready_url() {
  if [ -n "${BRIDGE_READY_URL:-}" ]; then printf '%s' "$BRIDGE_READY_URL"; return; fi
  local port; port="$(env_value PORT)"
  printf 'http://127.0.0.1:%s/api/health/ready' "${port:-3001}"
}

wait_ready() {
  local url deadline
  url="$(ready_url)"
  deadline=$(( $(date +%s) + READY_SECONDS ))
  while [ "$(date +%s)" -le "$deadline" ]; do
    if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then return 0; fi
    sleep "${BRIDGE_READY_POLL_SECONDS:-3}"
  done
  return 1
}

require_install() {
  [ -f "$INSTALL_DIR/docker-compose.yml" ] || fail "no Bridge installation in $INSTALL_DIR (set BRIDGE_DIR)"
  command -v docker >/dev/null 2>&1 || fail "docker is not installed"
}

check_settings() {
  local missing=() key
  for key in JWT_SECRET REFRESH_SECRET POSTGRES_PASSWORD; do
    [ -n "$(env_value "$key")" ] || missing+=("$key")
  done
  [ "${#missing[@]}" -eq 0 ] || fail "these settings are empty in $INSTALL_DIR/.env: ${missing[*]}"
}

backup_database() {
  local stamp file
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$DATA_DIR/backups"
  file="$DATA_DIR/backups/pre-upgrade-${stamp}.sql.gz"
  compose exec -T postgres pg_dump -U bridge -d bridge --no-owner | gzip > "$file"
  # A backup that is empty or not readable is no backup: stop before anything changes.
  gzip -t "$file" 2>/dev/null || { rm -f "$file"; fail "the backup could not be read back; nothing was changed"; }
  [ "$(gzip -cd "$file" | head -c 1 | wc -c)" -gt 0 ] || { rm -f "$file"; fail "the backup is empty; nothing was changed"; }
  printf '%s' "$file"
}

cmd_status() {
  require_install
  compose ps
  if curl -fsS --max-time 5 "$(ready_url)" >/dev/null 2>&1; then say "ready"; else say "not ready"; return 1; fi
}

cmd_upgrade() {
  require_install
  check_settings
  local backup previous image
  backup="$(backup_database)"
  say "backup: $backup"
  previous="$(compose images -q bridge 2>/dev/null | head -n 1 || true)"
  image="$(compose config --images 2>/dev/null | grep -m1 -E 'bridge' || true)"
  compose pull --ignore-buildable
  compose up -d --build
  if wait_ready; then say "upgraded and ready"; return 0; fi
  say "the new version did not become ready within ${READY_SECONDS}s"
  if [ -n "$previous" ] && [ -n "$image" ]; then
    docker tag "$previous" "$image"
    compose up -d --no-build bridge
    if wait_ready; then
      say "the previous version is running again."
    else
      say "the previous version did not become ready either."
    fi
  fi
  say "If the database was changed by the new version, restore it with: BRIDGE_RESTORE_CONFIRM=RESTORE backup/restore.sh $backup"
  return 1
}

cmd_repair() {
  require_install
  check_settings
  local dir
  for dir in postgres redis uploads backups; do mkdir -p "$DATA_DIR/$dir"; done
  compose config -q || fail "docker-compose.yml is not valid"
  compose up -d --force-recreate --no-build
  if wait_ready; then say "repaired and ready"; return 0; fi
  say "still not ready; the cause is in: docker compose -f $INSTALL_DIR/docker-compose.yml logs bridge"
  return 1
}

cmd_uninstall() {
  require_install
  local delete_data=0 confirm=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --delete-data) delete_data=1 ;;
      --confirm) shift; confirm="${1:-}" ;;
      *) fail "unknown option $1" ;;
    esac
    shift
  done
  if [ "$delete_data" -eq 1 ] && [ "$confirm" != "$CONFIRM_PHRASE" ]; then
    fail "deleting the data needs --confirm \"$CONFIRM_PHRASE\"; nothing was changed"
  fi
  compose down --remove-orphans
  case "$INSTALL_DIR" in /|/usr|/usr/*|/etc|/var|/home|"") fail "refusing to remove $INSTALL_DIR" ;; esac
  rm -rf -- "$INSTALL_DIR"
  say "removed the program in $INSTALL_DIR"
  if [ "$delete_data" -eq 1 ]; then
    case "$DATA_DIR" in /|/usr|/usr/*|/etc|/var|/home|"") fail "refusing to remove $DATA_DIR" ;; esac
    rm -rf -- "$DATA_DIR"
    say "deleted the data in $DATA_DIR"
  else
    say "the data stays in $DATA_DIR (database, uploads, backups); install.sh uses it again"
  fi
}

main() {
  local command="${1:-}"
  [ "$#" -gt 0 ] && shift
  case "$command" in
    status) cmd_status ;;
    upgrade) cmd_upgrade ;;
    repair) cmd_repair ;;
    uninstall) cmd_uninstall "$@" ;;
    *) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; [ -n "$command" ] && exit 2 || exit 0 ;;
  esac
}

main "$@"
