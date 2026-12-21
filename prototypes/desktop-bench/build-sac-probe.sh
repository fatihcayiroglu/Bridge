set -e
base=/root/bridge-desktop-bench
export RUSTUP_HOME=$base/rustup CARGO_HOME=$base/cargo PATH="$base/cargo/bin:/usr/local/bin:/usr/bin:/bin"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq gcc-mingw-w64-x86-64 >/dev/null
rustup target add x86_64-pc-windows-gnu >/dev/null 2>&1
cd /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/desktop-bench/sac-probe
CARGO_TARGET_DIR=$base/target-win cargo build --release --target x86_64-pc-windows-gnu -q
mkdir -p /mnt/d/bridge-desktop-bench/win; cp $base/target-win/x86_64-pc-windows-gnu/release/sac-probe.exe /mnt/d/bridge-desktop-bench/win/
ls -la /mnt/d/bridge-desktop-bench/win/
