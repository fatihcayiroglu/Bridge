#!/usr/bin/env bash
# usage: cargo-in-wsl.sh <app-dir> <cargo args...>   (runs cargo with the bench toolchain)
base=/root/bridge-desktop-bench
export RUSTUP_HOME=$base/rustup CARGO_HOME=$base/cargo CARGO_TARGET_DIR=$base/target
export PATH="$CARGO_HOME/bin:/usr/local/bin:/usr/bin:/bin"
cd "$base/src/$1" && shift && cargo "$@"
