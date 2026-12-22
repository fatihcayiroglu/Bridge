#!/usr/bin/env bash
curl -sSfL https://archive.mesa3d.org/ | grep -o "mesa-25\.2\.8[^\"<]*" | sort -u
ls -la /root/bridge-desktop-bench/mesa
