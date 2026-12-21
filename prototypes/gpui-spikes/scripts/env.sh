# source me: toolchain + paths for GPUI spikes inside WSL BridgeP7-Acceptance-20261115
export RUSTUP_HOME=/root/bridge-desktop-bench/rustup CARGO_HOME=/root/bridge-desktop-bench/cargo
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-/root/gpui-spikes/target}
export PATH="$CARGO_HOME/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export SPIKES_WIN=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-spikes
export SPIKES_SRC=/root/gpui-spikes/src
