'use strict';

// Used only by the disposable SFU scenario. Load the regular entrypoint so
// environment hydration precedes runtime imports, then observe adopted native
// routers through their own close events. Production INFO stays identity-free.
const fs = require('node:fs');
const path = require('node:path');
const traceDir = process.env.MN_SFU_TRACE_DIR;
if (!traceDir || !path.isAbsolute(traceDir)) throw new Error('SFU lab trace directory missing');
const traceFile = path.join(traceDir, `sfu-routers-${process.pid}.jsonl`);
fs.closeSync(fs.openSync(traceFile, 'wx', 0o600));
const record = (event, data) => fs.appendFileSync(traceFile,
  JSON.stringify({ event, node: process.env.INSTANCE_ID, pid: process.pid, at: Date.now(), ...data }) + '\n');

const roomsFile = require.resolve(path.resolve('dist/socket/handlers/mediasoup/rooms.js'));
const workersFile = require.resolve(path.resolve('dist/socket/handlers/mediasoup/workers.js'));
const timer = setInterval(() => {
  const rooms = require.cache[roomsFile]?.exports.sfuRooms;
  const workers = require.cache[workersFile]?.exports.sfuWorkers;
  if (!rooms || !workers) return;
  clearInterval(timer);
  const set = rooms.set;
  rooms.set = function (channelId, room) {
    const routerId = room.router.id;
    const workerPid = workers[room._workerIndex]?.pid;
    if (typeof routerId !== 'string' || !Number.isSafeInteger(workerPid) || workerPid <= 1) {
      throw new Error('cannot observe SFU router without native identity');
    }
    const fields = { channelId, routerId, workerPid };
    room.router.observer.once('close', () => record('close', fields));
    record('open', fields);
    return set.call(this, channelId, room);
  };
  record('ready');
}, 10);
timer.unref();
require(path.resolve('dist/index.js'));
