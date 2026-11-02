'use strict';

// Select the requested OS, never a lexically "latest" unrelated runtime.
// Shared by early boot and the smoke so both resolve the same stable device.
function selectSimulator(inventory, runtime) {
  if (!/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-\d+(?:-\d+)*$/.test(runtime || '')) {
    throw new Error('EXPLICIT_IOS_RUNTIME_REQUIRED');
  }
  const devices = inventory?.devices?.[runtime];
  if (!Array.isArray(devices)) throw new Error(`IOS_RUNTIME_NOT_AVAILABLE: ${runtime}`);
  const phones = devices.filter(d => d?.isAvailable === true &&
    typeof d.name === 'string' && d.name.startsWith('iPhone') &&
    typeof d.udid === 'string' && /^[0-9a-f-]{36}$/i.test(d.udid));
  phones.sort((a, b) => a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid));
  const device = phones.find(d => d.name === 'iPhone SE (3rd generation)') || phones[0];
  if (!device) throw new Error(`IOS_PHONE_NOT_AVAILABLE: ${runtime}`);
  return { runtime, name: device.name, udid: device.udid, state: device.state };
}

if (require.main === module) {
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    const selected = selectSimulator(JSON.parse(fs.readFileSync(0, 'utf8')), process.argv[2]);
    const out = process.env.IOS_EVIDENCE_DIR || 'e2e/ios/results';
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'selected-simulator.json'), JSON.stringify(selected, null, 2) + '\n');
    process.stdout.write(selected.udid + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { selectSimulator };
