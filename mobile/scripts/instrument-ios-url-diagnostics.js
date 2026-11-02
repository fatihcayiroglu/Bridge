'use strict';
// CI-only instrumentation of the actual generated source compiled by Xcode.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function instrumentSource(source) {
  const hook = /^([ \t]*)return ApplicationDelegateProxy\.shared\.application\(app, open: url, options: options\)(\r?)$/gm;
  const matches = [...source.matchAll(hook)];
  if (matches.length !== 1 || source.includes('[BridgeURL]')) {
    throw new Error('Expected one uninstrumented generated URL proxy return; refusing unknown source');
  }
  // Use the same logging API in existing lifecycle callbacks to calibrate
  // whether absence of an openURL marker is an observable native result.
  // Validate every hook before writing; never introduce a new callback.
  const lifecycle = [
    { name: 'didFinishLaunching', hook: /^([ \t]*)func application\(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: \[UIApplication\.LaunchOptionsKey: Any\]\?\) -> Bool \{(\r?)$/gm },
    ...['applicationWillResignActive', 'applicationDidEnterBackground', 'applicationWillEnterForeground', 'applicationDidBecomeActive'].map(name => ({
      name,
      hook: new RegExp(`^([ \\t]*)func ${name}\\(_ application: UIApplication\\) \\{(\\r?)$`, 'gm'),
    })),
  ];
  for (const probe of lifecycle) {
    if ([...source.matchAll(probe.hook)].length !== 1) {
      throw new Error(`Expected one generated ${probe.name} callback; refusing unknown source`);
    }
  }
  let next = source.replace(hook, (_line, indent, cr) => [
    `${indent}NSLog("[BridgeURL] native openURL received")`,
    `${indent}let bridgeURLAccepted = ApplicationDelegateProxy.shared.application(app, open: url, options: options)`,
    `${indent}NSLog("[BridgeURL] proxy accepted=%@", bridgeURLAccepted ? "true" : "false")`,
    `${indent}return bridgeURLAccepted`,
  ].join(cr ? '\r\n' : '\n') + cr);
  for (const probe of lifecycle) {
    next = next.replace(probe.hook, (line, indent, cr) =>
      `${line}\n${indent}    NSLog("[BridgeURL] lifecycle ${probe.name}")${cr}`);
  }
  return next;
}

function instrumentIosUrlDiagnostics(root = path.resolve(__dirname, '../..')) {
  const file = path.join(root, 'ios/App/App/AppDelegate.swift');
  const source = fs.readFileSync(file, 'utf8');
  const next = instrumentSource(source);
  fs.writeFileSync(file, next);
  return { source: 'ios/App/App/AppDelegate.swift', sha256: crypto.createHash('sha256').update(next).digest('hex') };
}

module.exports = { instrumentSource, instrumentIosUrlDiagnostics };
if (require.main === module) console.log(JSON.stringify(instrumentIosUrlDiagnostics()));
