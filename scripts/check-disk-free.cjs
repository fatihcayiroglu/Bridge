#!/usr/bin/env node
'use strict';
// Local guard for the disk-budget rule: no heavy build when Windows free space is under 20 GB.
// Read-only. Prints one JSON line. Exits 0 unless --enforce is given and the rule is broken.
// Inside WSL the Windows drive (/mnt/c) is what matters: the Linux disk is a file on it and
// reports free space the host may not have.
const fs = require('fs');
const path = require('path');

const MINIMUM_GB = 20;
const toGB = (bytes) => Math.round((bytes / 1073741824) * 10) / 10;

function check({ platform = process.platform, cwd = process.cwd(), statfs = fs.statfsSync, exists = fs.existsSync, readdir = fs.readdirSync } = {}) {
  const measure = (target) => {
    const s = statfs(target);
    return { drive: target, freeGB: toGB(s.bavail * s.bsize), totalGB: toGB(s.blocks * s.bsize) };
  };
  if (platform === 'win32') {
    const host = measure(path.win32.parse(cwd).root.toUpperCase());
    return { ...host, heavyBuildAllowed: host.freeGB >= MINIMUM_GB };
  }
  const wslHost = exists('/mnt/c');
  const host = measure(wslHost ? '/mnt/c' : cwd);
  const result = { ...host, heavyBuildAllowed: host.freeGB >= MINIMUM_GB };
  if (wslHost) {
    const linux = measure('/');
    result.linuxFreeGB = linux.freeGB;
    result.heavyBuildAllowed = result.heavyBuildAllowed && linux.freeGB >= MINIMUM_GB;
  }
  if (exists('/var/tmp')) result.stages = readdir('/var/tmp').filter((name) => /^bridge-/.test(name)).length;
  return result;
}

function main(argv) {
  const result = check();
  console.log(JSON.stringify(result));
  return argv.includes('--enforce') && !result.heavyBuildAllowed ? 1 : 0;
}

module.exports = { check, MINIMUM_GB };

if (require.main === module) process.exit(main(process.argv.slice(2)));
