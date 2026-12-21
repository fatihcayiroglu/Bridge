#!/usr/bin/env bash
# Spike 4 lab evidence in WSL: private PipeWire graph; fake screen node (videotestsrc) + null sink tone.
source "$(dirname "$0")/env.sh"; source "$(dirname "$0")/gui-env.sh"
out=$SPIKES_WIN/logs/screencast; mkdir -p $out
install -m 755 /root/gpui-spikes/target/release/screencast-probe $GUI_BIN/
rm -rf /tmp/sc-out /tmp/sc-rt; mkdir -p /tmp/sc-out /tmp/sc-rt; chmod 777 /tmp/sc-out; chown 1000:1000 /tmp/sc-rt; chmod 700 /tmp/sc-rt
cat > $GUI_BIN/sc-session.sh <<'EOS'
#!/usr/bin/env bash
O=/tmp/sc-out; export XDG_RUNTIME_DIR=/tmp/sc-rt
exec > $O/session.log 2>&1
set -x
pipewire & sleep 1; wireplumber & sleep 1; pipewire-pulse & sleep 2
pw-cli create-node adapter '{ factory.name=support.null-audio-sink node.name=bridge-null media.class=Audio/Sink object.linger=true audio.position=[FL FR] }'
sleep 1
sid=$(pw-dump | python3 -c "import json,sys; d=json.load(sys.stdin); print([o['id'] for o in d if o.get('info',{}).get('props',{}).get('node.name')=='bridge-null'][0])")
wpctl set-default $sid; wpctl status | head -40
python3 - <<'PY'
import math, struct, wave
w = wave.open('/tmp/sc-out/tone440.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
w.writeframes(b''.join(struct.pack('<hh', v, v) for v in (int(12000*math.sin(2*math.pi*440*i/48000)) for i in range(48000*12))))
w.close()
PY
pw-play --target bridge-null /tmp/sc-out/tone440.wav &
gst-launch-1.0 -q videotestsrc is-live=true pattern=ball ! video/x-raw,format=BGRx,width=1280,height=720,framerate=30/1 ! pipewiresink mode=provide stream-properties="props,media.class=Video/Source,node.name=bridge-fake-screen" &
sleep 2
vid=$(pw-dump | python3 -c "import json,sys; d=json.load(sys.stdin); print([o['id'] for o in d if o.get('info',{}).get('props',{}).get('node.name')=='bridge-fake-screen'][0])")
echo "fake screen node $vid"
/tmp/gpui-spikes-bin/screencast-probe --video node:$vid --audio monitor --seconds 6 --out $O/node-mode > $O/node-mode.stdout 2> $O/node-mode.stderr
# Portal path: WSL has xdg-desktop-portal but no ScreenCast backend -> expected failure, recorded.
timeout 20 /tmp/gpui-spikes-bin/screencast-probe --video portal --audio none --seconds 2 --out $O/portal-mode > $O/portal-mode.stdout 2> $O/portal-mode.stderr
echo "portal exit=$?"
kill %1 %2 %3 %4 %5 2>/dev/null; sleep 0.5
EOS
chmod 755 $GUI_BIN/sc-session.sh
as_user dbus-run-session -- $GUI_BIN/sc-session.sh
cp -r /tmp/sc-out/* $out/ 2>/dev/null; rm -f $out/tone440.wav
ls -la /root/gpui-spikes/target/release/screencast-probe | awk '{print "binary bytes", $5}'
echo done
