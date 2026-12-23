'use strict';

// P7 log privacy (iOS Debug builds), route R2. Capacitor iOS 8.4.3 prints every plugin rejection
// to the native log: `CAPLog.print("ERROR MESSAGE: ", payload.prefix(512))` in JS.swift, where
// payload is the rejection JSON (message, data). This rewrites that one call to print plugin,
// method and error code only, as one string: CAPLog prints every item by itself, and another
// thread's line could land in between. The rejection delivered to the app is unchanged.
//
// Like redact-ios-bridge-results.js (R1) it reviews the complete pinned SDK file and fails closed
// on any other shape or version. plan() reviews without writing; apply() writes atomically.
// NOTE: Swift is not compiled in this repository's Linux CI; the mobile-ios workflow's
// xcodebuild compiles the rewritten source. Every symbol used (call.pluginId, call.method,
// self.errorCode) is already used in the same JSResultError type.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const RAW_ERROR = 'CAPLog.print("ERROR MESSAGE: ", payload.prefix(512))';
const SAFE_ERROR = 'CAPLog.print("ERROR MESSAGE: [payload redacted] \\(call.pluginId) \\(call.method) \\(self.errorCode ?? "none")")';
const REVIEWED_JS_SWIFT_SHA256 = '7e3fba42d2698ee5e10b37b18cbf44917ad20c98ecff88c97293b3ce6381f283';
const RELATIVE = path.join('node_modules', '@capacitor', 'ios', 'Capacitor', 'Capacitor', 'JS.swift');

function planIosRejectionLog(root) {
  const sdk = path.join(root, 'node_modules', '@capacitor', 'ios');
  if (fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink() || fs.lstatSync(sdk).isSymbolicLink()) {
    throw new Error('IOS_REJECTION_LOG_SHARED_DEPENDENCY_ROOT');
  }
  if (JSON.parse(fs.readFileSync(path.join(sdk, 'package.json'), 'utf8')).version !== '8.4.3') throw new Error('IOS_REJECTION_LOG_SDK_REVIEW_REQUIRED');
  const file = path.join(root, RELATIVE);
  const source = fs.readFileSync(file, 'utf8');
  if (createHash('sha256').update(source.replace(SAFE_ERROR, RAW_ERROR)).digest('hex') !== REVIEWED_JS_SWIFT_SHA256) {
    throw new Error('IOS_REJECTION_LOG_SOURCE_REVIEW_REQUIRED');
  }
  const raw = source.split(RAW_ERROR).length - 1;
  const safe = source.split(SAFE_ERROR).length - 1;
  if (raw === 0 && safe === 1) return { file, next: null };
  if (raw !== 1 || safe !== 0) throw new Error('IOS_REJECTION_LOG_SOURCE_REVIEW_REQUIRED');
  return { file, next: source.replace(RAW_ERROR, SAFE_ERROR) };
}

function applyIosRejectionLogPlan(plan) {
  if (!plan.next) return { changed: false };
  const temporary = `${plan.file}.bridge-${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, plan.next, { flag: 'wx', mode: fs.statSync(plan.file).mode });
    fs.renameSync(temporary, plan.file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return { changed: true };
}

const redactIosRejectionLog = (root) => applyIosRejectionLogPlan(planIosRejectionLog(root));

module.exports = { planIosRejectionLog, applyIosRejectionLogPlan, redactIosRejectionLog, RAW_ERROR, SAFE_ERROR, RELATIVE };
