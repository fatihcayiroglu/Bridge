#!/usr/bin/env node
'use strict';
// Classify the *built* iOS app's URL entrypoint without treating routing or
// successful XCTest confirmation as proof of a JavaScript appUrlOpen callback.
// This deliberately does not modify application lifecycle or CI acceptance.
const fs = require('node:fs');
const crypto = require('node:crypto');

function auditIosUrlLifecycle({ info, generatedDelegate, manifest, sdkVersion }) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw new Error('Built Info.plist JSON required');
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(sdkVersion))) throw new Error('Explicit numeric iOS SDK version required');
  if (info.CFBundleIdentifier !== 'com.bridge.app') throw new Error('Built app identity mismatch');

  const schemes = (Array.isArray(info.CFBundleURLTypes) ? info.CFBundleURLTypes : [])
    .flatMap(entry => Array.isArray(entry?.CFBundleURLSchemes) ? entry.CFBundleURLSchemes : [])
    .filter(value => typeof value === 'string');
  if (!schemes.includes('com.bridge.app')) throw new Error('Built app is missing the Bridge URL scheme');

  if (!manifest || manifest.source !== 'ios/App/App/AppDelegate.swift' ||
      typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error('Generated delegate source manifest required');
  }
  const generatedSha256 = crypto.createHash('sha256').update(generatedDelegate).digest('hex');
  if (manifest.sha256 !== generatedSha256) throw new Error('Generated URL delegate changed after instrumentation');
  const appDelegateOpenUrl = /\bfunc\s+application\s*\([\s\S]{0,350}?\bopen\s+url:\s*URL\b/.test(generatedDelegate);
  const nativeStageMarkers = generatedDelegate.includes('[BridgeURL] native openURL received') &&
    generatedDelegate.includes('[BridgeURL] proxy accepted=');
  const forwardedThroughCapacitor = generatedDelegate.includes('ApplicationDelegateProxy.shared.application(app, open: url, options: options)');
  if (!appDelegateOpenUrl || !nativeStageMarkers || !forwardedThroughCapacitor) {
    throw new Error('Generated AppDelegate lacks the expected instrumented Capacitor URL entrypoint');
  }

  const sceneManifest = info.UIApplicationSceneManifest;
  const sceneConfigurations = sceneManifest && typeof sceneManifest === 'object' &&
    !Array.isArray(sceneManifest) ? sceneManifest.UISceneConfigurations : null;
  const sceneConfigurationCount = sceneConfigurations && typeof sceneConfigurations === 'object' &&
    !Array.isArray(sceneConfigurations)
    ? Object.values(sceneConfigurations).reduce((count, items) =>
      count + (Array.isArray(items) ? items.length : 0), 0) : 0;
  const lifecycleMode = sceneConfigurationCount > 0 ? 'scene-configured' : 'legacy-app-delegate';
  const warnings = [];
  if (lifecycleMode === 'legacy-app-delegate') {
    warnings.push('No configured UIScene lifecycle in built bundle; this is an iOS 27 SDK migration risk, not a proven explanation for iOS 26 URL delivery failures.');
  }
  return {
    bundleId: info.CFBundleIdentifier,
    sdkVersion: String(sdkVersion),
    urlSchemeDeclared: true,
    generatedDelegateSha256: generatedSha256,
    appDelegateOpenUrlInstrumented: true,
    lifecycleMode,
    sceneConfigurationCount,
    warnings,
    proofLimit: 'Metadata and generated Swift only. I07 PASS still requires a real XCTest and the actual JS dispatch log.',
  };
}

if (require.main === module) {
  if (process.argv.length !== 6) {
    console.error('usage: audit-ios-url-lifecycle.cjs built-Info.json generated-AppDelegate.swift generated-source-sha256.json SDK-version');
    process.exitCode = 2;
  } else {
    try {
      const result = auditIosUrlLifecycle({
        info: JSON.parse(fs.readFileSync(process.argv[2], 'utf8')),
        generatedDelegate: fs.readFileSync(process.argv[3], 'utf8'),
        manifest: JSON.parse(fs.readFileSync(process.argv[4], 'utf8')),
        sdkVersion: process.argv[5],
      });
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

module.exports = { auditIosUrlLifecycle };
