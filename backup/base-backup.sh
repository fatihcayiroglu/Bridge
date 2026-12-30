#!/bin/sh
# A copy of the whole database cluster to start from when it is brought back to a moment.
# Run it where PostgreSQL runs (a replication connection is needed), as the account it runs as.
#
#   BACKUP_ROOT=/backups POSTGRES_USER=bridge sh base-backup.sh
set -eu
umask 077
BACKUP_ROOT="${BACKUP_ROOT:-/backups}"
NAME="base_$(date -u +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_ROOT/base"
PART="$BACKUP_ROOT/base/.$NAME.part"
pg_basebackup -h "${POSTGRES_HOST:-/var/run/postgresql}" -p "${POSTGRES_PORT:-5432}" -U "${POSTGRES_USER:-bridge}" \
  -D "$PART" --format=plain --wal-method=stream --checkpoint=fast --manifest-checksums=SHA256
pg_verifybackup "$PART"
# Only a copy that was read back whole gets a name somebody would restore from.
mv "$PART" "$BACKUP_ROOT/base/$NAME"
echo "BASE_BACKUP=$BACKUP_ROOT/base/$NAME"
