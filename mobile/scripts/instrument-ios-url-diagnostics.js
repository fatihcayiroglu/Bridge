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
  return source.replace(hook, (_line, indent, cr) => [
    `${indent}NSLog("[BridgeURL] native openURL received")`,
    `${indent}let bridgeURLAccepted = ApplicationDelegateProxy.shared.application(app, open: url, options: options)`,
    `${indent}NSLog("[BridgeURL] proxy accepted=%@", bridgeURLAccepted ? "true" : "false")`,
    `${indent}return bridgeURLAccepted`,
  ].join(cr ? '\r\n' : '\n') + cr);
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
