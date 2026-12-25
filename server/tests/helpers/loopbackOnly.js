// server/tests/helpers/loopbackOnly.js — loaded before every suite.
//
// supertest starts its server with listen(0): any free port, on all addresses. macOS counts a port as free for that
// although another process already has it on 127.0.0.1, and gives the connection to that one. With several Jest workers a
// request now and then reached the server of another suite (2000 of 20000 tries with 2000 ports taken). On 127.0.0.1 itself
// no port is given twice. A test that names an address or a port keeps it. Linux does not do this and is left alone.
const net = require('net');
const vm = require('vm');

const MARK = Symbol.for('bridge.test.loopbackOnly');
/** @type {any} Neither the mark nor `_listen2` is in Node's types. */
const server = net.Server.prototype;
if (process.platform === 'darwin' && !server[MARK]) {
  // supertest reads the address in the same turn. listen() with an address looks it up first and answers later; the step
  // after that, which Node keeps under this old name, does not.
  if (typeof server._listen2 !== 'function') throw new Error('loopbackOnly.js: this Node has no net.Server._listen2');
  // `net` is shared by all suites of a worker: made in the outer context, the function does not keep the first suite alive.
  const wrap = vm.runInThisContext(`(listen) => function (...args) {
    if (args[0] !== 0 || typeof args[1] === 'string' || this.listening) return listen.apply(this, args);
    const done = args.find((one) => typeof one === 'function');
    if (done) this.once('listening', done);
    this._listen2('127.0.0.1', 0, 4, typeof args[1] === 'number' ? args[1] : 511);
    return this;
  }`);
  server.listen = wrap(server.listen);
  Object.defineProperty(server, MARK, { value: true });
}
