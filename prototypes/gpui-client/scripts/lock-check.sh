d=$(dirname "$0")
bash $d/cargo.sh metadata --locked --offline --format-version 1 > /dev/null && echo LOCK_OK || echo LOCK_STALE
sha256sum /root/gpui-client-src/prototypes/gpui-client/Cargo.lock /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-client/Cargo.lock
