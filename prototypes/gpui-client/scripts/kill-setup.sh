ps -eo pid,ppid,etime,cmd | grep -E "gpui-client/devserver/setup.sh|bridge-build/gpui" | grep -v grep
for p in $(pgrep -f "gpui-client/devserver/setup.sh"); do pkill -TERM -P $p; kill -TERM $p; done
sleep 1; ps -eo pid,cmd | grep -E "devserver|bridge-build/gpui" | grep -v grep || echo "none left"
