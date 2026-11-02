#!/usr/bin/env bash
# Read files directly: a successful quiet grep must not SIGPIPE a cat producer
# and turn observed evidence into a false negative under pipefail.
ios_console_has() {
  [ "$#" -eq 3 ] && [ -n "$1" ] && [ -r "$2" ] && [ -r "$3" ] || return 2
  grep -Fq -- "$1" "$2" "$3"
}
