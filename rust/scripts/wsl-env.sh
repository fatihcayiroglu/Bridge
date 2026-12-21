# Sourced by the rust/ scripts. Builds run only inside WSL (Windows Smart App
# Control blocks locally built unsigned executables on the host).
export RUSTUP_HOME=/root/bridge-desktop-bench/rustup
export CARGO_HOME=/root/bridge-desktop-bench/cargo
export PATH="$CARGO_HOME/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/root/bridge-rust-core/target}"
export BRIDGE_NODE="${BRIDGE_NODE:-/root/.cache/bridge-codex-media11.gf7UH6TL/node-v24.20.0-linux-x64/bin/node}"
RUST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export RUST_ROOT
