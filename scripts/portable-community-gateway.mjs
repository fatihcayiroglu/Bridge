import { createRequire } from 'node:module';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { exportToIrcLog, exportToMatrixEvents, GatewayError } = require('../server/dist/lib/migrationGatewayExport.js');
const { assertBoundedJson, GATEWAY_LIMITS } = require('../server/dist/lib/migrationGatewayCommon.js');

async function readDocument(file) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new TypeError('Expected a regular file');
    if (info.size > GATEWAY_LIMITS.maxBytes) throw new RangeError('Export exceeds gateway size limit');
    const data = Buffer.alloc(GATEWAY_LIMITS.maxBytes + 1);
    let count = 0;
    while (count < data.length) {
      const { bytesRead } = await handle.read(data, count, data.length - count, count);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    if (count > GATEWAY_LIMITS.maxBytes) throw new RangeError('Export exceeds gateway size limit');
    const document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, count)));
    assertBoundedJson(document);
    return document;
  } finally {
    await handle.close();
  }
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { permissions: { type: 'string' }, version: { type: 'string', default: '1' } },
  });
  const [format, structurePath] = positionals;
  if (positionals.length !== 2 || (format !== 'matrix' && format !== 'irc') || !/^\d{1,10}$/.test(values.version)) {
    console.error('Usage: node scripts/portable-community-gateway.mjs matrix|irc STRUCTURE.json [--permissions PERMISSIONS.json] [--version 1]');
    process.exitCode = 2;
  } else {
    const structure = await readDocument(structurePath);
    const permissions = values.permissions ? await readDocument(values.permissions) : undefined;
    const convert = format === 'matrix' ? exportToMatrixEvents : exportToIrcLog;
    const result = convert({ structure, permissions, formatVersion: Number(values.version) });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  // File contents and filesystem paths can include private data.
  console.error(error instanceof GatewayError ? error.code : 'Could not convert the portable community export');
  process.exitCode = 1;
}
