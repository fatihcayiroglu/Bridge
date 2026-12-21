source "$(dirname "$0")/env.sh"
cargo --version; rustc --version; ls /root; ls /root/gpui-spikes 2>&1
df -h / /mnt/d | tail -2; nproc; free -g | head -2
ls $CARGO_HOME/registry/src/*/ | wc -l
timeout 8 curl -sI https://index.crates.io/config.json | head -1
lsb_release -ds
dpkg -l | grep -E 'libpipewire|at-spi2|pyatspi|accerciser|libdbus-1-dev|clang |libssl-dev|protobuf|libxkbcommon-dev|cmake |ninja|python3-pip|xdotool|ibus|fcitx' | awk '{print $2, $3}'
ls $CARGO_HOME/registry/src/*/ | grep -iE 'accesskit|webrtc|pipewire|ashpd|zbus' 
