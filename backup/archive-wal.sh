#!/bin/sh
# archive_command for PostgreSQL: keeps every change since the last base backup, so that the database can be
# brought back to any moment (backup/restore-to-time.sh). See docs/BACKUP-RESTORE.md §7.
#
#   archive_command = 'WAL_ARCHIVE_DIR=/backups/wal sh /usr/local/bin/archive-wal.sh %p %f'
#
# PostgreSQL deletes a segment as soon as this answers 0, so 0 means: the whole file is on the disk.
set -eu
umask 077
[ $# -eq 2 ] || { echo "usage: archive-wal.sh PATH NAME" >&2; exit 64; }
: "${WAL_ARCHIVE_DIR:?WAL_ARCHIVE_DIR is needed}"
case "$2" in
  '' | */* | .*) echo "archive-wal: refused name" >&2; exit 64 ;;
esac
mkdir -p "$WAL_ARCHIVE_DIR"
target="$WAL_ARCHIVE_DIR/$2"
if [ -e "$target" ]; then
  # Asked twice after a crash: the same file is fine, another one must never replace it.
  cmp -s "$1" "$target" && exit 0
  echo "archive-wal: $2 is there already and differs" >&2
  exit 1
fi
part="$WAL_ARCHIVE_DIR/.$2.part"
cp "$1" "$part"
sync "$part"
mv "$part" "$target"
sync "$WAL_ARCHIVE_DIR"
