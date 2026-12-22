which node npm psql pg_ctl redis-server 2>&1; node --version 2>&1
ls /opt /srv /home 2>&1; ls /home/*/ 2>&1 | head
ss -ltnp 2>/dev/null | head -20
systemctl is-system-running 2>&1; ls /run/user 2>&1
id 1000; echo DBUS=$DBUS_SESSION_BUS_ADDRESS
ls /mnt/wslg/runtime-dir
apt-cache policy python3-pyatspi libpipewire-0.3-dev pipewire xdg-desktop-portal accerciser libclang-dev 2>/dev/null | grep -E '^[a-z]|Candidate|Installed'
