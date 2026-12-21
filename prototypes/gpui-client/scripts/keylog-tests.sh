#!/usr/bin/env bash
# Default build (no key logging) + verification build (--features key-log), app crate only. Compile + unit tests.
d=$(dirname "$0")
echo "=== default features"; nice -n 10 bash $d/cargo.sh test -p bridge-gpui-client --no-fail-fast -j 4; a=$?
echo "=== --features key-log"; nice -n 10 bash $d/cargo.sh test -p bridge-gpui-client --features key-log --lib --test keylog_config -j 4; b=$?
echo "DEFAULT_EXIT=$a KEYLOG_EXIT=$b"; exit $((a|b))
