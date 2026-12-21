ls /usr/lib/postgresql/*/bin/initdb; which moto_server redis-server; ls /root/.local/bin 2>/dev/null | grep moto; find / -maxdepth 4 -name moto_server -type f 2>/dev/null | head -3
ls -d /var/tmp/wt* 2>/dev/null | head; ls /mnt/d/bridge-build 2>/dev/null
ps -eo pid,user,etime,cmd | grep -E "node |postgres|redis|cargo|rustc" | grep -v grep | head -20
df -h / | tail -1
