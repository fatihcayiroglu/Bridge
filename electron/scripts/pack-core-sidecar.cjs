const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { chmodSync, copyFileSync, mkdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { Arch } = require('builder-util');

const targets = {
  win32: { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' },
  linux: { x64: 'x86_64-unknown-linux-gnu', arm64: 'aarch64-unknown-linux-gnu' },
};

function matchesArchitecture(bytes, platform, arch) {
  if (platform === 'linux') {
    const machine = arch === 'x64' ? 62 : 183;
    return bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
      bytes[4] === 2 && bytes[5] === 1 && bytes.readUInt16LE(18) === machine;
  }
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') return false;
  const pe = bytes.readUInt32LE(60);
  const machine = arch === 'x64' ? 0x8664 : 0xaa64;
  return pe <= bytes.length - 6 && bytes.toString('latin1', pe, pe + 4) === 'PE\0\0' &&
    bytes.readUInt16LE(pe + 4) === machine;
}

// Pack beside app.asar, before electron-builder signs Windows executables.
module.exports = ({ appOutDir, electronPlatformName, arch }) => {
  const platformTargets = targets[electronPlatformName];
  if (!platformTargets) return;
  const architecture = Arch[arch];
  const target = platformTargets[architecture];
  if (!target) throw new Error(`Bridge core sidecar has no target for ${electronPlatformName}/${architecture}`);
  const electronRoot = path.join(__dirname, '..');
  const targetDir = path.resolve(process.env.CARGO_TARGET_DIR || path.join(electronRoot, '.bridge-native', 'target'));
  const filename = electronPlatformName === 'win32' ? 'bridge-core-sidecar.exe' : 'bridge-core-sidecar';
  const manifest = path.join(electronRoot, '..', 'rust', 'Cargo.toml');
  execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', manifest,
    '-p', 'bridge-core-sidecar', '--target', target, '--target-dir', targetDir], { stdio: 'inherit' });
  const binary = path.join(targetDir, target, 'release', filename);
  const resources = path.join(appOutDir, 'resources', 'bridge-core');
  const bytes = readFileSync(binary);
  if (!matchesArchitecture(bytes, electronPlatformName, architecture)) {
    throw new Error(`Wrong binary architecture for Bridge core sidecar ${target}`);
  }
  mkdirSync(resources, { recursive: true });
  const installed = path.join(resources, filename);
  copyFileSync(binary, installed);
  if (electronPlatformName === 'linux') chmodSync(installed, 0o755);
  console.log(`BRIDGE_CORE_PACKAGED=${target} SHA256=${createHash('sha256').update(bytes).digest('hex')}`);
};
