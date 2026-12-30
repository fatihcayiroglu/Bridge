#!/bin/sh
# Prepares a NEW data directory that PostgreSQL, once started on it, brings to the state of a moment.
# It touches neither the damaged data directory nor the archive, and starts nothing.
#
#   sh restore-to-time.sh BASE_BACKUP WAL_ARCHIVE '2026-12-24 13:05:00+00' NEW_DATA_DIRECTORY
#
# Afterwards: pg_ctl -D NEW_DATA_DIRECTORY start. If the archive ends before that moment, PostgreSQL 13 and
# later refuse to start, and do not quietly answer with less.
set -eu
umask 077
[ $# -eq 4 ] || { echo "usage: restore-to-time.sh BASE_BACKUP WAL_ARCHIVE TIME NEW_DATA_DIRECTORY" >&2; exit 64; }
BASE=$1 WAL=$2 MOMENT=$3 NEW=$4
[ -f "$BASE/backup_manifest" ] || { echo "not a base backup: $BASE" >&2; exit 66; }
[ -d "$WAL" ] || { echo "no such archive: $WAL" >&2; exit 66; }
# These become part of a command and of a settings file.
case "$MOMENT" in
  *[!0-9:.+\ -]* | '') echo "the moment has to look like 2026-12-24 13:05:00+00" >&2; exit 64 ;;
  *[0-9]+[0-9]* | *:[0-9]*-[0-9]*) ;;
  *) echo "the moment needs its time zone, as in +00" >&2; exit 64 ;;
esac
case "$WAL" in
  /*) ;;
  *) echo "the archive has to be given from / on" >&2; exit 64 ;;
esac
case "$WAL" in
  *[!A-Za-z0-9/._-]*) echo "unusual characters in the path of the archive" >&2; exit 64 ;;
esac
if [ -e "$NEW" ] && [ -n "$(ls -A "$NEW")" ]; then
  echo "refused: $NEW is not empty" >&2
  exit 73
fi
pg_verifybackup "$BASE"
mkdir -p "$NEW"
cp -a "$BASE/." "$NEW/"
chmod 700 "$NEW"
cat >> "$NEW/postgresql.auto.conf" <<CONF
restore_command = 'cp $WAL/%f "%p"'
recovery_target_time = '$MOMENT'
recovery_target_action = 'promote'
CONF
touch "$NEW/recovery.signal"
echo "RESTORE_PREPARED=$NEW"
