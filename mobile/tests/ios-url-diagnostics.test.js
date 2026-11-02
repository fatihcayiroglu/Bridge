'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { instrumentSource, instrumentIosUrlDiagnostics } = require('../scripts/instrument-ios-url-diagnostics');

const original = [
  'import UIKit', 'import Capacitor',
  'class AppDelegate {',
  '    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {',
  '        return true', '    }',
  ...['applicationWillResignActive', 'applicationDidEnterBackground', 'applicationWillEnterForeground', 'applicationDidBecomeActive'].flatMap(name => [
    `    func ${name}(_ application: UIApplication) {`, '    }',
  ]),
  '    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {',
  '        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)',
  '    }', '}', '',
].join('\n');

describe('actual generated iOS URL diagnostics', () => {
  it('instruments the generated Xcode input and leaves the reference delegate untouched', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-url-'));
    try {
      const generated = path.join(root, 'ios/App/App/AppDelegate.swift');
      const reference = path.join(root, 'mobile/ios/App/App/AppDelegate.swift');
      for (const file of [generated, reference]) fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(generated, original);
      fs.writeFileSync(reference, '// reference: must not become the compiled diagnostic source');
      const result = instrumentIosUrlDiagnostics(root);
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.readFileSync(generated, 'utf8')).toContain('[BridgeURL]');
      expect(fs.readFileSync(reference, 'utf8')).toBe('// reference: must not become the compiled diagnostic source');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it.each(['\n', '\r\n'])('preserves the template and line endings around the one proxy hook: %j', eol => {
    const next = instrumentSource(original.replace(/\n/g, eol));
    expect(next.startsWith(['import UIKit', 'import Capacitor'].join(eol))).toBe(true);
    expect(next.endsWith(['    }', '}', ''].join(eol))).toBe(true);
    expect(next.match(/ApplicationDelegateProxy\.shared\.application\(/g)).toHaveLength(1);
    if (eol === '\r\n') expect(next.replace(/\r\n/g, '')).not.toContain('\n');
  });
  it('rejects missing, changed or duplicate hooks instead of silently missing the compiled target', () => {
    expect(() => instrumentSource('// unknown template')).toThrow('refusing unknown source');
    expect(() => instrumentSource(original.replace('open: url', 'open: changed'))).toThrow('refusing unknown source');
    expect(() => instrumentSource(original + original)).toThrow('refusing unknown source');
  });
  it('refuses a second instrumentation rather than changing the original proxy return again', () => {
    expect(() => instrumentSource(instrumentSource(original))).toThrow('refusing unknown source');
  });
  it('adds only fixed lifecycle log calls and preserves every original callback and return', () => {
    const next = instrumentSource(original);
    const logs = next.split('\n').filter(line => line.includes('NSLog(')).map(line => line.trim());
    expect(logs).toEqual([
      'NSLog("[BridgeURL] lifecycle didFinishLaunching")',
      ...['applicationWillResignActive', 'applicationDidEnterBackground', 'applicationWillEnterForeground', 'applicationDidBecomeActive']
        .map(name => `NSLog("[BridgeURL] lifecycle ${name}")`),
      'NSLog("[BridgeURL] native openURL received")',
      'NSLog("[BridgeURL] proxy accepted=%@", bridgeURLAccepted ? "true" : "false")',
    ]);
    // Reversibility guards against changing application behavior while adding
    // evidence. There are no URL/options/state payloads, new callbacks or waits.
    const restored = next.split('\n').filter(line => !line.includes('NSLog(')).join('\n')
      .replace('let bridgeURLAccepted = ApplicationDelegateProxy.shared.application(app, open: url, options: options)',
        'return ApplicationDelegateProxy.shared.application(app, open: url, options: options)')
      .replace(/^.*return bridgeURLAccepted\n/m, '');
    expect(restored).toBe(original);
  });
  it.each(['didFinishLaunchingWithOptions', 'applicationWillResignActive', 'applicationDidEnterBackground', 'applicationWillEnterForeground', 'applicationDidBecomeActive'])(
    'refuses an absent or duplicate lifecycle hook without changing the generated input: %s', name => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ios-calibration-'));
      try {
        const file = path.join(root, 'ios/App/App/AppDelegate.swift');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const hookLine = original.split('\n').find(line => line.includes(name));
        for (const source of [original.replace(name, 'unexpectedCallback'), original + hookLine + '\n']) {
          fs.writeFileSync(file, source);
          expect(() => instrumentIosUrlDiagnostics(root)).toThrow('refusing unknown source');
          expect(fs.readFileSync(file, 'utf8')).toBe(source);
        }
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
});
