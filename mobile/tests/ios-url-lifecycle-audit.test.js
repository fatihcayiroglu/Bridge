'use strict';
const crypto = require('node:crypto');
const { auditIosUrlLifecycle } = require('../../e2e/ios/audit-ios-url-lifecycle.cjs');

const delegate = [
  'import UIKit',
  'func application(_ app: UIApplication, open url: URL,',
  '    options: [UIOpenURLOptionsKey: Any] = [:]) -> Bool {',
  '  NSLog("[BridgeURL] native openURL received")',
  '  let bridgeURLAccepted = ApplicationDelegateProxy.shared.application(app, open: url, options: options)',
  '  NSLog("[BridgeURL] proxy accepted=%@", bridgeURLAccepted ? "true" : "false")',
  '  return bridgeURLAccepted',
  '}',
].join('\n');
const sha256 = crypto.createHash('sha256').update(delegate).digest('hex');
const manifest = { source: 'ios/App/App/AppDelegate.swift', sha256 };
const info = {
  CFBundleIdentifier: 'com.bridge.app',
  CFBundleURLTypes: [{ CFBundleURLSchemes: ['com.bridge.app'] }],
};
const inspect = (overrides = {}) => auditIosUrlLifecycle({
  info, generatedDelegate: delegate, manifest, sdkVersion: '26.2', ...overrides,
});

describe('built iOS URL lifecycle diagnostics', () => {
  it('records legacy app delegate lifecycle without promoting iOS26 failure to a proven cause', () => {
    const result = inspect();
    expect(result.lifecycleMode).toBe('legacy-app-delegate');
    expect(result.appDelegateOpenUrlInstrumented).toBe(true);
    expect(result.generatedDelegateSha256).toBe(sha256);
    expect(result.warnings[0]).toMatch(/not a proven explanation/);
    expect(result.proofLimit).toMatch(/I07 PASS still requires/);
    expect(result).not.toHaveProperty('dispatchPassed');
  });
  it('distinguishes an explicit scene configuration from a missing scene manifest', () => {
    const result = inspect({ info: { ...info, UIApplicationSceneManifest: {
      UISceneConfigurations: { UIWindowSceneSessionRoleApplication: [
        { UISceneConfigurationName: 'Default Configuration' },
      ] },
    } } });
    expect(result.lifecycleMode).toBe('scene-configured');
    expect(result.sceneConfigurationCount).toBe(1);
    expect(result.warnings).toEqual([]);
  });
  it('rejects a wrong bundle or missing custom scheme in the built app', () => {
    expect(() => inspect({ info: { ...info, CFBundleIdentifier: 'com.unrelated.app' } }))
      .toThrow('identity mismatch');
    expect(() => inspect({ info: { ...info, CFBundleURLTypes: [] } }))
      .toThrow('missing the Bridge URL scheme');
  });
  it('refuses changed generated source or a missing native proxy instead of claiming instrumentation', () => {
    expect(() => inspect({ generatedDelegate: delegate + '\n// unexpected edit' }))
      .toThrow('changed after instrumentation');
    const missing = delegate.replace('ApplicationDelegateProxy.shared.application(app, open: url, options: options)', 'true');
    expect(() => inspect({
      generatedDelegate: missing,
      manifest: { ...manifest, sha256: crypto.createHash('sha256').update(missing).digest('hex') },
    })).toThrow('lacks the expected instrumented Capacitor');
  });
  it('refuses ambiguous SDK and invalid manifests', () => {
    expect(() => inspect({ sdkVersion: '' })).toThrow('numeric iOS SDK');
    expect(() => inspect({ manifest: { ...manifest, sha256: 'bad' } }))
      .toThrow('Generated delegate source manifest');
  });
});
