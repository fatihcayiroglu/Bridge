'use strict';

// P7 log privacy, Android: the routes by which a native-call payload could reach logcat,
// pinned to the reviewed Capacitor Android 8.4.3 source and this app's own Java sources.
// See docs/P7_IOS_LOG_PRIVACY_AUDIT_20261107.md §3.4.
//
// Reviewed facts (each guarded; negative controls prove the guards fire):
//  1. Capacitor's Logger prints only when CapConfig.isLoggingEnabled(), and the default
//     logging behaviour ("debug") equals isDebug. WebView debugging also defaults to isDebug.
//     The app sets neither (checked for both Capacitor configs in ios-native-log-routes.test.js).
//  2. BridgeWebChromeClient.onConsoleMessage forwards every WebView console message through
//     that gated Logger and returns true (Chromium does not log it itself). It filters only
//     Capacitor's group headers. So in DEBUG builds, console.dir payloads (successful plugin
//     results) DO reach logcat. That residual is pinned here so any change is re-reviewed.
//  3. This app's own Java code logs only through debuggable-gated helpers or the reviewed
//     startup probe line, and only metadata (event, seq, kind, op, ms, code, counts). Never a
//     preference key or value, an owner id, or a plugin result.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const SDK = path.join(ROOT, 'node_modules/@capacitor/android');
const CAP = path.join(SDK, 'capacitor/src/main/java/com/getcapacitor');
const APP = path.join(ROOT, 'mobile/android/app/src/main/java/com/bridge/app');
const read = (p) => fs.readFileSync(p, 'utf8');

function sdkGateProblems({ capConfig, logger, bridge }) {
  const problems = [];
  if (!/default:\s*\/\/ LOG_BEHAVIOR_DEBUG\s*loggingEnabled = isDebug;/.test(capConfig)) problems.push('default logging behaviour no longer equals isDebug');
  if (!/case LOG_BEHAVIOR_NONE:\s*loggingEnabled = false;/.test(capConfig)) problems.push('"none" no longer disables logging');
  if (!capConfig.includes('webContentsDebuggingEnabled = JSONUtils.getBoolean(configJSON, "android.webContentsDebuggingEnabled", isDebug);')) problems.push('WebView debugging default changed');
  if (!/public static boolean shouldLog\(\) \{\s*return config == null \|\| config\.isLoggingEnabled\(\);/.test(logger)) problems.push('Logger gate changed');
  for (const level of ['verbose', 'debug', 'info', 'warn']) {
    if (!new RegExp(`public static void ${level}\\(String tag, String message\\) \\{\\s*if \\(!shouldLog\\(\\)\\) \\{\\s*return;`).test(logger)) problems.push(`Logger.${level} ungated`);
  }
  if (!bridge.includes('WebView.setWebContentsDebuggingEnabled(this.config.isWebContentsDebuggingEnabled());')) problems.push('WebView debugging wiring changed');
  return problems;
}

function consoleRouteProblems(chromeClient) {
  const problems = [];
  const m = /public boolean onConsoleMessage\(ConsoleMessage consoleMessage\) \{([\s\S]*?)\n {4}\}/.exec(chromeClient);
  if (!m) return ['onConsoleMessage not found'];
  const body = m[1];
  if (/\bLog\.[vdiwe]\(|System\.out/.test(body)) problems.push('console messages logged without the Logger gate');
  if (!/Logger\.(error|warn|debug|info)\(tag, msg/.test(body)) problems.push('console messages no longer routed through Logger');
  if (!/return true;\s*$/.test(body.trim() + '\n') && !/return true;/.test(body)) problems.push('onConsoleMessage no longer consumes the message');
  // Known residual, pinned: only Capacitor's group headers are filtered, so console.dir payloads pass in Debug builds.
  if (!chromeClient.includes('return !(msg.contains("%cresult %c") || msg.contains("%cnative %c") || msg.equalsIgnoreCase("console.groupEnd"));')) problems.push('console filter changed (re-review the console.dir payload residual)');
  return problems;
}

const REVIEWED_UNCONDITIONAL = new Set([
  // MainActivity emoji startup probe: a stage name and a boolean; no user data.
  'android.util.Log.i("BridgeEmojiStartupProbe",',
]);
const DEBUG_HELPER = /^\s*if \(debuggable\) Log\.i\((TAG|LOG_TAG), message\);$/;
// String literals in a debug(...) call are fixed text; every concatenated expression must be one
// of these reviewed metadata values (sequence, key CATEGORY, op, error code, counts, duration).
const DEBUG_EXPRESSIONS_ALLOWED = new Set(['seq', 'kind', 'op', 'failure.code', 'removed', 'entries.size()', '(SystemClock.elapsedRealtime() - start)']);
function debugCallProblem(call) {
  const args = call.replace(/^debug\(/, '').replace(/\);$/, '');
  const exprs = args.replace(/"(?:[^"\\]|\\.)*"/g, '\u0000').split('+').map((x) => x.trim()).filter((x) => x && x !== '\u0000');
  if (!/^"event=/.test(args)) return 'does not start with a fixed "event=" literal';
  const bad = exprs.filter((x) => !DEBUG_EXPRESSIONS_ALLOWED.has(x));
  return bad.length ? `unreviewed expression(s): ${bad.join(', ')}` : null;
}

function appLogProblems(files) {
  const problems = [];
  for (const [name, src] of Object.entries(files)) {
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      const t = line.trim();
      if (/\b(Log|android\.util\.Log)\.[vdiwe]\(|System\.(out|err)\.|printStackTrace\(/.test(t) && !t.startsWith('//')) {
        if (!DEBUG_HELPER.test(line) && !REVIEWED_UNCONDITIONAL.has(t)) problems.push(`${name}:${i + 1}: ${t.slice(0, 80)}`);
      }
    });
    // Every debug(...) call (possibly spanning lines) carries metadata only.
    for (const call of src.replace(/\n\s+\+/g, ' +').match(/\bdebug\("[^\n]*?\);/g) || []) {
      const why = debugCallProblem(call.replace(/\s+/g, ' '));
      if (why) problems.push(`${name}: debug() ${why}: ${call.slice(0, 90)}`);
    }
  }
  return problems;
}

function appJavaFiles() {
  const out = {};
  for (const f of fs.readdirSync(APP)) if (f.endsWith('.java')) out[f] = read(path.join(APP, f));
  return out;
}

describe('Android native log routes (P7 log privacy)', () => {
  test('the reviewed Capacitor Android SDK version is installed (an upgrade requires a new review)', () => {
    expect(JSON.parse(read(path.join(SDK, 'package.json'))).version).toBe('8.4.3');
  });

  test('Capacitor logs and opens WebView debugging only when isDebug (default behaviour)', () => {
    expect(sdkGateProblems({ capConfig: read(path.join(CAP, 'CapConfig.java')), logger: read(path.join(CAP, 'Logger.java')), bridge: read(path.join(CAP, 'Bridge.java')) })).toEqual([]);
  });

  test('WebView console messages go only through the gated Logger; the console.dir residual is pinned', () => {
    expect(consoleRouteProblems(read(path.join(CAP, 'BridgeWebChromeClient.java')))).toEqual([]);
  });

  test("the app's own Java code logs only metadata, behind the debuggable flag or the reviewed probe line", () => {
    const files = appJavaFiles();
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['BridgeNavigationStorePlugin.java', 'MainActivity.java']));
    expect(appLogProblems(files)).toEqual([]);
    // Non-vacuous: every debug(...) call in the plugin is parsed, including multi-line ones.
    const nav = files['BridgeNavigationStorePlugin.java'];
    const parsed = (nav.replace(/\n\s+\+/g, ' +').match(/\bdebug\("[^\n]*?\);/g) || []).length;
    expect(parsed).toBe((nav.match(/\bdebug\("/g) || []).length);
    expect(parsed).toBeGreaterThanOrEqual(10);
  });

  describe('negative controls', () => {
    const gate = () => ({ capConfig: read(path.join(CAP, 'CapConfig.java')), logger: read(path.join(CAP, 'Logger.java')), bridge: read(path.join(CAP, 'Bridge.java')) });
    test('logging forced on in release is caught', () => {
      const g = gate();
      expect(sdkGateProblems({ ...g, capConfig: g.capConfig.replace('loggingEnabled = isDebug;', 'loggingEnabled = true;') })).not.toEqual([]);
    });
    test('an ungated Logger level is caught', () => {
      const g = gate();
      expect(sdkGateProblems({ ...g, logger: g.logger.replace(/(public static void info\(String tag, String message\) \{\s*)if \(!shouldLog\(\)\) \{\s*return;\s*\}/, '$1') })).not.toEqual([]);
    });
    test('console messages written straight to logcat, or a changed filter, are caught', () => {
      const chrome = read(path.join(CAP, 'BridgeWebChromeClient.java'));
      expect(consoleRouteProblems(chrome.replace('Logger.info(tag, msg);', 'Log.i(tag, msg);'))).not.toEqual([]);
      expect(consoleRouteProblems(chrome.replace('|| msg.equalsIgnoreCase("console.groupEnd")', ''))).not.toEqual([]);
    });
    test.each([
      ['an unconditional Log of a value', '        Log.i(TAG, "value=" + value);'],
      ['a debug() line with the preference key', '        debug("event=requested key=" + key);'],
      ['a debug() line with the owner id', '        debug("event=committed owner=" + owner);'],
      ['printStackTrace', '        e.printStackTrace();'],
    ])('%s is caught', (_l, line) => {
      expect(appLogProblems({ 'Fixture.java': `class F {\n${line}\n}` })).not.toEqual([]);
    });
  });
});
