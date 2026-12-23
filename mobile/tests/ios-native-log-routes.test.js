'use strict';

// P7 iOS log privacy: every route by which a native-call payload could reach the
// device log, pinned to the reviewed Capacitor 8.4.3 behaviour and this app's
// configuration. See docs/P7_IOS_LOG_PRIVACY_AUDIT_20261107.md.
//
// Reviewed facts (each guarded below; a negative control proves each guard fires):
//  1. Native logging (CAPLog) and Web Inspector are on only in Debug builds, or when
//     Info.plist CAPACITOR_DEBUG resolves to "true". The app sets no loggingBehavior
//     and no webContentsDebuggingEnabled, and the curated plist and the overlay never
//     hard-code CAPACITOR_DEBUG.
//  2. Successful native results and call options are logged on the JS side with
//     console.dir/groupCollapsed only. Those methods are NOT forwarded to the native
//     Console plugin, so they stay in the (Debug-only) Web Inspector.
//  3. Rejections are printed natively ("ERROR MESSAGE:", up to 512 chars) and forwarded
//     via console.error. Bridge's own native plugin rejects with literal, payload-free
//     messages only, and its Swift sources never log.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const SDK = path.join(ROOT, 'node_modules/@capacitor/ios');
const CAP = path.join(SDK, 'Capacitor/Capacitor');
const read = (p) => fs.readFileSync(p, 'utf8');
const REVIEWED_BRIDGED_CONSOLE = ['debug', 'error', 'info', 'log', 'trace', 'warn'];

/** Problems in native-bridge.js that would route payloads into the forwarded console. */
function nativeBridgeProblems(js) {
  const problems = [];
  const m = /const BRIDGED_CONSOLE_METHODS = \[([^\]]*)\]/.exec(js);
  const bridged = m ? m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean) : null;
  if (!bridged || JSON.stringify([...bridged].sort()) !== JSON.stringify(REVIEWED_BRIDGED_CONSOLE)) problems.push('bridged console methods changed');
  if (bridged && bridged.some((x) => ['dir', 'group', 'groupCollapsed', 'groupEnd', 'table'].includes(x))) problems.push('payload console method is bridged');
  if (!js.includes("c.dir(JSON.stringify(result.data));")) problems.push('successful result data no longer logged via console.dir');
  if (!/c\.groupCollapsed\('%cnative %c'[^\n]*\n\s*c\.dir\(call\);/.test(js)) problems.push('call options no longer logged via console.dir');
  if (!js.includes("if (cap.isLoggingEnabled && pluginName !== 'Console') {")) problems.push('call logging no longer gated by isLoggingEnabled');
  if (!js.includes("if (cap.isLoggingEnabled && result.pluginId !== 'Console') {")) problems.push('result logging no longer gated by isLoggingEnabled');
  return problems;
}

/** Problems in the Swift logging gate (Debug-only unless CAPACITOR_DEBUG == "true"). */
function loggingGateProblems({ configurationM, bridgeSwift, descriptorSwift }) {
  const problems = [];
  if (!/case CAPInstanceLoggingBehaviorDebug:\s*_loggingEnabled = debug;/.test(configurationM)) problems.push('debug logging behaviour no longer tied to the debug flag');
  if (!/default:\s*_loggingEnabled = false;/.test(configurationM)) problems.push('unknown logging behaviour no longer disables logging');
  const devEnv = /public static var isDevEnvironment: Bool \{([\s\S]*?)\n {4}\}/.exec(bridgeSwift);
  if (!devEnv || !/#if DEBUG\s*return true\s*#else[\s\S]*CAPACITOR_DEBUG[\s\S]*debugValue == "true"[\s\S]*return false\s*#endif/.test(devEnv[1])) problems.push('isDevEnvironment gate changed');
  if (!/#if DEBUG\s*isWebDebuggable = true\s*#else[\s\S]*CAPACITOR_DEBUG[\s\S]*debugValue == "true"/.test(descriptorSwift)) problems.push('web inspector gate changed');
  return problems;
}

/** Problems in this app's configuration that would enable logging/inspection in Release. */
function appConfigProblems({ capacitorConfig, curatedPlist, overlay }) {
  const problems = [];
  // Both configs: the root capacitor.config.js (what the Capacitor CLI reads) and mobile/capacitor.config.ts.
  if (/loggingBehavior/.test(capacitorConfig)) problems.push('a Capacitor config sets loggingBehavior (re-review Release logging)');
  if (/webContentsDebuggingEnabled/.test(capacitorConfig)) problems.push('a Capacitor config sets webContentsDebuggingEnabled');
  if (/CAPACITOR_DEBUG/.test(curatedPlist)) problems.push('curated Info.plist sets CAPACITOR_DEBUG');
  if (/CAPACITOR_DEBUG['"]?\s*[:=]|\[['"]CAPACITOR_DEBUG['"]\]\s*=/.test(overlay)) problems.push('overlay writes CAPACITOR_DEBUG');
  return problems;
}

// Ungated prints in the CapacitorCordova layer, reviewed 2026-11-07: fixed text, a Cordova plugin
// class/name, or an error description. No user payload. They print in Release too, and no Cordova
// plugin is installed. Any other ungated print fails.
const REVIEWED_UNGATED = new Set([
  'NSLog(@"Error: Couldn\'t initialize regex");',
  'NSLog(@"Exec: Retrieved new exec messages by chaining.");',
  'NSLog(@"Invalid callback id received by sendPluginResult");',
  'NSLog(@"CDVPlugin class %@ (pluginName: %@) does not exist.", className, pluginName);',
  'NSLog(@"NSArray JSONString error: %@", [error localizedDescription]);',
]);

/** Native prints in SDK sources that bypass the gated CAPLog (CAPLog.swift itself excluded). */
function ungatedNativePrints(files) {
  const problems = [];
  for (const [name, src] of Object.entries(files)) {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, ''));
    for (const line of code) {
      if (!/\bNSLog\s*\(|\bos_log\s*\(|\bdebugPrint\s*\(|\bLogger\s*\(|(^|[^.\w])print\s*\(/.test(line)) continue;
      if (!REVIEWED_UNGATED.has(line.trim())) problems.push(`${name}: ${line.trim().slice(0, 80)}`);
    }
  }
  return problems;
}

/** The reviewed payload bounds of the remaining CAPLog routes (R2, R3). */
function routeShapeProblems({ jsSwift, delegationSwift }) {
  const problems = [];
  if ((jsSwift.match(/CAPLog\.print\(/g) || []).length !== 5) problems.push('JS.swift CAPLog routes changed');
  // R2: either the reviewed shipped form (bounded to 512 chars) or the redacted form applied by
  // the iOS overlay (redact-ios-rejection-log.js) when the installed SDK has been synced.
  if (!jsSwift.includes('CAPLog.print("ERROR MESSAGE: ", payload.prefix(512))')
    && !jsSwift.includes('CAPLog.print("ERROR MESSAGE: [payload redacted] \\(call.pluginId) \\(call.method) \\(self.errorCode ?? "none")")')) problems.push('R2 rejection log no longer bounded to 512 chars');
  if (!delegationSwift.includes('CAPLog.print("⚡️  To Native -> ", pluginId, method, callbackId)')) problems.push('R3 call log changed (may now carry options)');
  return problems;
}

/** Problems in Bridge's own native plugin sources (payload-free rejections, no logging). */
function pluginSwiftProblems(files) {
  const problems = [];
  for (const [name, src] of Object.entries(files)) {
    if (/\b(CAPLog\.print|NSLog|os_log|Swift\.print|debugPrint|modulePrint)\s*\(|^\s*print\s*\(|\bLogger\s*\(/m.test(src)) problems.push(`${name}: logs`);
    for (const call of src.match(/call\.reject\([^\n]*/g) || []) {
      // Allowed: literal message, optional literal code, optional numeric-only data
      // (`nil, ["status": Int(status)]`, the Keychain OSStatus).
      if (!/^call\.reject\("[^"\\]*"(, "[A-Z_]+"(, nil, \["[a-z]+": Int\([a-z]+\)\])?)?\)/.test(call)) problems.push(`${name}: non-literal or interpolated rejection: ${call.slice(0, 60)}`);
    }
  }
  return problems;
}

function pluginSwiftFiles() {
  const dir = path.join(ROOT, 'mobile/plugins');
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && e.name !== 'node_modules') walk(p);
      else if (e.isFile() && e.name.endsWith('.swift')) out[path.relative(ROOT, p)] = read(p);
    }
  };
  walk(dir);
  return out;
}

describe('iOS native log routes (P7 log privacy)', () => {
  test('the reviewed Capacitor iOS SDK version is installed (an upgrade requires a new review)', () => {
    expect(JSON.parse(read(path.join(SDK, 'package.json'))).version).toBe('8.4.3');
  });

  test('installed native-bridge.js keeps payloads out of the forwarded console', () => {
    expect(nativeBridgeProblems(read(path.join(CAP, 'assets/native-bridge.js')))).toEqual([]);
  });

  test('installed SDK enables native logging and Web Inspector only for Debug or CAPACITOR_DEBUG == "true"', () => {
    expect(loggingGateProblems({
      configurationM: read(path.join(CAP, 'CAPInstanceConfiguration.m')),
      bridgeSwift: read(path.join(CAP, 'CapacitorBridge.swift')),
      descriptorSwift: read(path.join(CAP, 'CAPInstanceDescriptor.swift')),
    })).toEqual([]);
  });

  test('the app does not enable logging or inspection for Release', () => {
    expect(appConfigProblems({
      capacitorConfig: read(path.join(ROOT, 'capacitor.config.js')) + '\n' + read(path.join(ROOT, 'mobile/capacitor.config.ts')),
      curatedPlist: read(path.join(ROOT, 'mobile/ios/App/App/Info.plist')),
      overlay: read(path.join(ROOT, 'mobile/scripts/apply-ios-overlay.js')),
    })).toEqual([]);
  });

  test('every native print in the SDK goes through the gated CAPLog (nothing bypasses the Debug-only gate)', () => {
    const files = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(swift|m)$/.test(e.name) && e.name !== 'CAPLog.swift') files[path.relative(SDK, p)] = read(p);
      }
    };
    walk(path.join(SDK, 'Capacitor'));
    walk(path.join(SDK, 'CapacitorCordova'));
    expect(Object.keys(files).length).toBeGreaterThan(20); // the guard is not vacuous
    expect(ungatedNativePrints(files)).toEqual([]);
  });

  test('the remaining payload-capable routes keep their reviewed bounds (R2 rejection ≤ 512 chars, R3 no options)', () => {
    expect(routeShapeProblems({
      jsSwift: read(path.join(CAP, 'JS.swift')),
      delegationSwift: read(path.join(CAP, 'WebViewDelegationHandler.swift')),
    })).toEqual([]);
  });

  test('no Cordova plugin is installed, so the Cordova options route (R4) is unreachable', () => {
    const deps = ['package.json', 'mobile/package.json'].flatMap((f) => {
      const p = JSON.parse(read(path.join(ROOT, f)));
      return Object.keys({ ...p.dependencies, ...p.devDependencies });
    });
    expect(deps.filter((d) => /cordova/i.test(d))).toEqual([]);
  });

  test("Bridge's native plugin rejects with literal messages only and never logs", () => {
    const files = pluginSwiftFiles();
    expect(Object.keys(files).length).toBeGreaterThan(0); // the guard is not vacuous
    expect(pluginSwiftProblems(files)).toEqual([]);
  });

  describe('negative controls: each guard fires on the change it protects against', () => {
    const js = () => read(path.join(CAP, 'assets/native-bridge.js'));
    test.each([
      ['dir becomes a bridged console method', (s) => s.replace("const BRIDGED_CONSOLE_METHODS = ['debug',", "const BRIDGED_CONSOLE_METHODS = ['dir', 'debug',")],
      ['successful results logged via console.log', (s) => s.replace('c.dir(JSON.stringify(result.data));', 'c.log(JSON.stringify(result.data));')],
      ['call options logged via console.log', (s) => s.replace('c.dir(call);', 'c.log(call);')],
      ['call logging ungated', (s) => s.replace("if (cap.isLoggingEnabled && pluginName !== 'Console') {", "if (pluginName !== 'Console') {")],
    ])('%s', (_label, mutate) => {
      expect(nativeBridgeProblems(mutate(js()))).not.toEqual([]);
    });

    test('logging enabled in every build', () => {
      const configurationM = read(path.join(CAP, 'CAPInstanceConfiguration.m')).replace('_loggingEnabled = debug;', '_loggingEnabled = true;');
      expect(loggingGateProblems({ configurationM, bridgeSwift: read(path.join(CAP, 'CapacitorBridge.swift')), descriptorSwift: read(path.join(CAP, 'CAPInstanceDescriptor.swift')) }))
        .toContain('debug logging behaviour no longer tied to the debug flag');
    });

    test.each([
      ['loggingBehavior production', { capacitorConfig: "ios: { loggingBehavior: 'production' }" }],
      ['inspection forced on', { capacitorConfig: 'ios: { webContentsDebuggingEnabled: true }' }],
      ['plist hard-codes CAPACITOR_DEBUG', { curatedPlist: '<key>CAPACITOR_DEBUG</key><string>true</string>' }],
      ['overlay writes CAPACITOR_DEBUG', { overlay: "info['CAPACITOR_DEBUG'] = 'true';" }],
    ])('%s', (_label, change) => {
      expect(appConfigProblems({ capacitorConfig: '', curatedPlist: '', overlay: '', ...change })).not.toEqual([]);
    });

    test.each([
      ['bare print', 'func f() {\n    print(result)\n}'],
      ['NSLog', 'NSLog("%@", payload)'],
      ['os_log', 'os_log("%{public}@", log: .default, payload)'],
      ['new Cordova NSLog with payload', 'NSLog(@"exec %@", command.arguments);'],
    ])('SDK %s bypassing CAPLog is caught', (_label, src) => {
      expect(ungatedNativePrints({ 'Fixture.swift': src })).toHaveLength(1);
      expect(ungatedNativePrints({ 'Fixture.swift': 'CAPLog.print("x", y) // print(z)' })).toEqual([]);
    });

    test('R2 unbounded or R3 carrying options is caught', () => {
      const jsSwift = read(path.join(CAP, 'JS.swift'));
      const delegationSwift = read(path.join(CAP, 'WebViewDelegationHandler.swift'));
      expect(routeShapeProblems({ jsSwift: jsSwift.replace('payload.prefix(512)', 'payload'), delegationSwift })).not.toEqual([]);
      expect(routeShapeProblems({ jsSwift, delegationSwift: delegationSwift.replace('pluginId, method, callbackId)', 'pluginId, method, callbackId, options)') })).not.toEqual([]);
    });

    test.each([
      ['interpolated rejection', 'call.reject("Decrypt failed: \\(plaintext)", "LOCAL_CRYPTO_INVALID")'],
      ['non-literal rejection', 'call.reject(error.localizedDescription)'],
      ['non-numeric rejection data', 'call.reject("Local encryption unavailable", "LOCAL_CRYPTO_KEYCHAIN", nil, ["detail": error.localizedDescription])'],
      ['NSLog of a value', 'NSLog("%@", result)'],
      ['bare print', '    print(result)'],
    ])('%s', (_label, line) => {
      expect(pluginSwiftProblems({ 'Fixture.swift': `func f() {\n${line}\n}` })).not.toEqual([]);
    });
  });
});
