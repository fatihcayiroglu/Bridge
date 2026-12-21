#!/usr/bin/env bash
# usage: run-logged.sh <logname> <script> [args] → logs/<logname>.log with EXIT=<rc>
d="$(cd "$(dirname "$0")/.." && pwd)"; name=$1; shift; s=$1; shift
mkdir -p "$d/logs"
bash "$d/$s" "$@" > "$d/logs/$name.log" 2>&1
rc=$?; echo "EXIT=$rc" >> "$d/logs/$name.log"; exit $rc
