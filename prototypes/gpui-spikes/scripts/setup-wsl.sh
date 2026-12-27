#!/usr/bin/env bash
# One-time WSL setup for GPUI capability spikes (idempotent). Logs to logs/setup-wsl.log
set -x
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq python3-pyatspi at-spi2-core libatk-adaptor gir1.2-atspi-2.0 dbus-x11 \
  libpipewire-0.3-dev pipewire pipewire-pulse wireplumber pipewire-bin libspa-0.2-dev \
  clang libclang-dev pkg-config libssl-dev protobuf-compiler \
  xdg-desktop-portal gstreamer1.0-pipewire gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
  libopus-dev libasound2-dev libudev-dev ibus ibus-gtk3 xdotool xvfb x11-utils
# Node 22 for the mediasoup signalling harness (mediasoup 3.31 needs node >= 22)
if [ ! -x /root/gpui-spikes/node/bin/node ]; then
  mkdir -p /root/gpui-spikes && cd /root/gpui-spikes
  v=v22.21.1
  curl -fsSLO https://nodejs.org/dist/$v/node-$v-linux-x64.tar.xz
  curl -fsSL https://nodejs.org/dist/$v/SHASUMS256.txt | grep " node-$v-linux-x64.tar.xz\$" | sha256sum -c -
  tar xf node-$v-linux-x64.tar.xz && mv node-$v-linux-x64 node && rm node-$v-linux-x64.tar.xz
fi
/root/gpui-spikes/node/bin/node --version
echo SETUP-DONE
