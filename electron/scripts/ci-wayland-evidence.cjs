// CI-only structural evidence. Never export raw Wayland strings, titles, URLs,
// paths, environment, profile data or arbitrary compositor/app log lines.
const fs = require('node:fs');
const path = require('node:path');
const MAX_BYTES = 1024 * 1024;
const MAX_EVENTS = 80;

function summarize(appLog, westonLog) {
  const counts = { seatAdvertised: 0, wmBaseAdvertised: 0, getToplevel: 0,
    sizeRequest: 0, configureAck: 0, missingSeatWarning: 0, displayError: 0 };
  const events = [];
  const matchers = [
    ['seatAdvertised', /wl_registry[#@]\d+\.global\(\d+, "wl_seat", \d+\)/],
    ['wmBaseAdvertised', /wl_registry[#@]\d+\.global\(\d+, "xdg_wm_base", \d+\)/],
    ['getToplevel', /xdg_surface[#@]\d+\.get_toplevel\(/],
    ['sizeRequest', /xdg_toplevel[#@]\d+\.set_(?:min|max)_size\(/],
    ['configureAck', /xdg_surface[#@]\d+\.ack_configure\(/],
    ['missingSeatWarning', /Gdk: gdk_seat_get_keyboard: assertion 'GDK_IS_SEAT \(seat\)' failed/],
    ['displayError', /wl_display[#@]\d+\.error\(/],
  ];
  let lineNumber = 0;
  for (const line of appLog.split('\n')) {
    lineNumber += 1;
    for (const [kind, pattern] of matchers) {
      if (!pattern.test(line)) continue;
      counts[kind] += 1;
      // Keep first/last observations without copying any input text.
      events.push({ line: lineNumber, kind });
      if (events.length > MAX_EVENTS) events.splice(MAX_EVENTS / 2, 1);
    }
  }
  const version = /\bweston\s+(\d+\.\d+\.\d+)\b/i.exec(westonLog)?.[1] ?? null;
  return { schema: 1, compositorVersion: version, counts, events,
    eventLimit: MAX_EVENTS,
    interpretation: 'Structural observations only; seat absence/warnings do not prove the cause of a missing window. No compatibility or root-cause PASS is inferred.' };
}

function readBounded(file) {
  if (!fs.existsSync(file)) return { text: '', present: false, truncated: false };
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const truncated = size > MAX_BYTES;
    const head = Buffer.alloc(Math.min(size, truncated ? MAX_BYTES / 2 : MAX_BYTES));
    fs.readSync(fd, head, 0, head.length, 0);
    if (!truncated) return { text: head.toString('utf8'), present: true, truncated };
    const tail = Buffer.alloc(MAX_BYTES / 2);
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    return { text: head.toString('utf8') + '\n' + tail.toString('utf8'), present: true, truncated };
  } finally { fs.closeSync(fd); }
}

function collect(appFile, westonFile, outputFile, exitCode) {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new Error('Invalid shell exit code');
  const app = readBounded(appFile);
  const weston = readBounded(westonFile);
  const evidence = { ...summarize(app.text, weston.text),
    originalSmokeExitCode: exitCode,
    input: { appPresent: app.present, westonPresent: weston.present,
      appTruncated: app.truncated, westonTruncated: weston.truncated,
      byteLimitPerLog: MAX_BYTES },
    recordedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  return evidence;
}

module.exports = { summarize, collect };
if (require.main === module) {
  const [appFile, westonFile, outputFile, exitCode] = process.argv.slice(2);
  if (!appFile || !westonFile || !outputFile || exitCode === undefined) throw new Error('Expected app log, compositor log, output file and smoke exit code');
  collect(appFile, westonFile, outputFile, Number(exitCode));
}
