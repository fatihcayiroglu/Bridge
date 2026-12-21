cd /mnt/d/bridge-linux-live-kit/spikes/native-mediasoup/harness
time (timeout 60 ../node/bin/node -e "const t=Date.now(); import('mediasoup').then(async m=>{const w=await m.createWorker(); console.log('worker ok', m.version, Date.now()-t,'ms'); w.close(); process.exit(0)}).catch(e=>{console.error('ERR',e); process.exit(1)})")
ls -la ../node/bin/node node_modules/mediasoup/worker/out/Release/mediasoup-worker
