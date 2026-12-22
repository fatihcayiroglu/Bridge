'use strict';

// P7 log privacy (Android Debug builds). Capacitor Android 8.4.3, which the app compiles from
// node_modules SOURCE (`cap sync` points :capacitor-android at node_modules/@capacitor/android/capacitor),
// writes two native-call payloads to logcat when logging is on (Debug builds):
//   A1  Bridge.callPluginMethod   Logger.verbose(... ", methodData: " + call.getData().toString())
//       → every plugin call's OPTIONS (e.g. a navigation preference key and value).
//   A2  MessageHandler.sendResponseMessage   Logger.debug("Sending plugin error: " + data.toString())
//       → every rejection's message and data.
// This rewrites exactly those two expressions so that callback id, plugin, method and the error
// CODE remain, and the payloads do not. Like redact-ios-bridge-results.js, it reviews the complete
// pinned SDK files and fails closed on any other shape or version.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const VERSION = '8.4.3';
const SDK_SRC = path.join('node_modules', '@capacitor', 'android', 'capacitor', 'src', 'main', 'java', 'com', 'getcapacitor');
const EDITS = [
  {
    file: 'Bridge.java',
    raw: '                        ", methodData: " +\n                        call.getData().toString()\n',
    safe: '                        ", methodData: [redacted]"\n',
    reviewedSha256: '862e5cca9f8fb6d4f5ffd534caaa3908876321c2dfc593fa0345b5fdbc4c4461',
  },
  {
    file: 'MessageHandler.java',
    raw: '                Logger.debug("Sending plugin error: " + data.toString());\n',
    safe: '                Logger.debug("Sending plugin error: " + call.getPluginId() + "." + call.getMethodName() + " code=" + errorResult.getWrappedResult().optString("code", "").replaceAll("[^A-Za-z0-9_.-]", "_"));\n',
    reviewedSha256: '5fa05c9148c4e24958f72b2d81747b416a73356693a8cb99249c557fdc9dec1a',
  },
];

class AndroidLogRedactionError extends Error {}

function redactAndroidPluginLogs(root) {
  for (const p of [path.join(root, 'node_modules'), path.join(root, 'node_modules', '@capacitor', 'android')]) {
    if (fs.lstatSync(p).isSymbolicLink()) throw new AndroidLogRedactionError('ANDROID_LOG_SHARED_DEPENDENCY_ROOT');
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@capacitor', 'android', 'package.json'), 'utf8'));
  if (pkg.version !== VERSION) throw new AndroidLogRedactionError('ANDROID_LOG_SDK_REVIEW_REQUIRED');
  // Review every file before changing any of them.
  const plan = EDITS.map((e) => {
    const file = path.join(root, SDK_SRC, e.file);
    const source = fs.readFileSync(file, 'utf8');
    const originalShape = source.replace(e.safe, e.raw);
    if (createHash('sha256').update(originalShape).digest('hex') !== e.reviewedSha256) throw new AndroidLogRedactionError(`ANDROID_LOG_SOURCE_REVIEW_REQUIRED: ${e.file}`);
    const raw = source.split(e.raw).length - 1;
    const safe = source.split(e.safe).length - 1;
    if (raw === 0 && safe === 1) return null;
    if (raw !== 1 || safe !== 0) throw new AndroidLogRedactionError(`ANDROID_LOG_SOURCE_REVIEW_REQUIRED: ${e.file}`);
    return { file, next: source.replace(e.raw, e.safe) };
  }).filter(Boolean);
  for (const { file, next } of plan) {
    // Atomic replacement; never write through a hard link shared with another checkout.
    const temporary = `${file}.bridge-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, next, { flag: 'wx', mode: fs.statSync(file).mode });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  return { changed: plan.length > 0, files: plan.map((p) => path.basename(p.file)) };
}

module.exports = { redactAndroidPluginLogs, AndroidLogRedactionError, EDITS, SDK_SRC, VERSION };
