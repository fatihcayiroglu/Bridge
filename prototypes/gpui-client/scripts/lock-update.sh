d=$(dirname "$0")
# Minimal lock update for bridge-core's new deps (zeroize, optional keyring): resolve + fetch online once,
# so the frozen run can stay --locked --offline.
bash $d/cargo.sh fetch > /tmp/lock-update.log 2>&1 && echo FETCHED || { tail -20 /tmp/lock-update.log; echo FETCH_FAILED; exit 1; }
cp /root/gpui-client-src/prototypes/gpui-client/Cargo.lock /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-client/Cargo.lock
bash $d/cargo.sh metadata --locked --offline --format-version 1 > /dev/null && echo LOCK_OK
grep -E "^\s+(Adding|Updating|Removing|Locking)" /tmp/lock-update.log
