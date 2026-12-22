#!/usr/bin/env bash
# usage: run-logged.sh <logname> <script> [args]  — runs scripts/<script> with args, tee to logs/<logname>.log, records exit code
d="$(cd "$(dirname "$0")/.." && pwd)"; name=$1; shift; s=$1; shift
bash "$d/scripts/$s" "$@" > "$d/logs/$name.log" 2>&1
rc=$?; echo "EXIT=$rc" >> "$d/logs/$name.log"; exit $rc
