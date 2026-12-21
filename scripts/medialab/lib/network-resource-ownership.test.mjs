import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// Model collisions with mock binaries, never touch the host's network state.
const moduleUrl = new URL('./net.mjs', import.meta.url).href;
function simulate({ table = false, namespace = false, action }) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-net-ownership-'));
  try {
    const bin = join(dir, 'bin'); mkdirSync(bin); mkdirSync(join(dir, 'logs'));
    const tableFile = join(dir, 'table'), nsFile = join(dir, 'namespace'), traceFile = join(dir, 'commands');
    writeFileSync(tableFile, table ? 'present' : '');
    writeFileSync(nsFile, namespace ? 'present' : '');
    writeFileSync(traceFile, '');
    const nft = `#!/bin/sh
printf 'nft %s\\n' "$*" >> "$TRACE"
case "$*" in
  'list tables') [ -s "$TABLE_STATE" ] && printf 'table inet medialab\\n'; exit 0 ;;
  'add table inet medialab') printf present > "$TABLE_STATE"; exit 0 ;;
  'delete table inet medialab') printf '' > "$TABLE_STATE"; exit 0 ;;
  'add chain inet medialab input '*|'flush chain inet medialab input') exit 0 ;;
esac
exit 30
`;
    const ip = `#!/bin/sh
printf 'ip %s\\n' "$*" >> "$TRACE"
case "$*" in
  'netns list') [ -s "$NETNS_STATE" ] && printf 'ml9 (id: 7)\\n'; exit 0 ;;
  'netns del ml9') printf '' > "$NETNS_STATE"; exit 0 ;;
  'netns add ml9'|'netns add ml0') printf present > "$NETNS_STATE"; exit 0 ;;
esac
exit 31
`;
    for (const [cmd, content] of [['nft', nft], ['ip', ip]]) {
      writeFileSync(join(bin, cmd), content); chmodSync(join(bin, cmd), 0o755);
    }
    const expression = {
      'collision-table': `try { n.resetFirewall(); result = 'allowed'; } catch { result = 'blocked'; }`,
      'foreign-table-teardown': `try { n.down(); result = 'ok'; } catch { result = 'failed'; }`,
      'collision-namespace': `try { await n.addClient(9); result = 'allowed'; } catch { result = 'blocked'; }`,
      'owned-table-lifecycle': `n.resetFirewall(); n.down(); n.down(); result = 'ok';`,
      'invalid-index': `try { await n.addClient(256); result = 'allowed'; } catch { result = 'blocked'; }`,
      'collision-before-alias': `Net.preflight = () => {}; try { n.up(); result = 'allowed'; } catch { result = 'blocked'; }`,
      'partial-namespace': `try { await n.addClient(9); } catch {} result = JSON.stringify([...n.clients.keys()]);`,
      'zero-index-client': `try { await n.addClient(0); } catch {} result = JSON.stringify([...n.clients.keys()]);`,
    }[action];
    const src = `import { Net } from ${JSON.stringify(moduleUrl)}; const n = new Net(${JSON.stringify(dir)}); let result = 'unhandled'; ${expression} console.log(result);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], {
      encoding: 'utf8', timeout: 6000,
      env: { ...process.env, PATH: bin + ':' + process.env.PATH,
        TRACE: traceFile, TABLE_STATE: tableFile, NETNS_STATE: nsFile },
    });
    assert.equal(r.status, 0, `action=${action}: ${r.stderr} ${r.stdout}`);
    return { verdict: r.stdout.trim(), trace: readFileSync(traceFile, 'utf8'),
      table: readFileSync(tableFile, 'utf8'), namespace: readFileSync(nsFile, 'utf8') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('foreign nftables table prevents startup without modification', () => {
  const r = simulate({ action: 'collision-table', table: true });
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.table, 'present');
  assert.doesNotMatch(r.trace, /nft delete table inet medialab/);
  assert.doesNotMatch(r.trace, /nft add table inet medialab/);
});
test('teardown with no ownership does not remove a foreign nftables table', () => {
  const r = simulate({ action: 'foreign-table-teardown', table: true });
  assert.equal(r.verdict, 'ok');
  assert.equal(r.table, 'present');
  assert.doesNotMatch(r.trace, /nft delete table inet medialab/);
});
test('preflight collision blocks firewall startup before altering loopback aliases', () => {
  const r = simulate({ action: 'collision-before-alias', table: true });
  assert.equal(r.verdict, 'blocked');
  assert.doesNotMatch(r.trace, /ip addr add/);
  assert.equal(r.table, 'present');
});
test('foreign namespace ml9 prevents client construction without deletion', () => {
  const r = simulate({ action: 'collision-namespace', namespace: true });
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.namespace, 'present');
  assert.doesNotMatch(r.trace, /ip netns del ml9/);
  assert.doesNotMatch(r.trace, /ip netns add ml9/);
});
test('lab-created firewall is removed once, without a second deletion attempt', () => {
  const r = simulate({ action: 'owned-table-lifecycle' });
  assert.equal(r.verdict, 'ok');
  assert.equal(r.table, '');
  assert.equal((r.trace.match(/nft delete table inet medialab/g) || []).length, 1);
});
test('out-of-range client index is rejected before netns commands', () => {
  const r = simulate({ action: 'invalid-index' });
  assert.equal(r.verdict, 'blocked');
  assert.doesNotMatch(r.trace, /ip netns/);
});

test('partial namespace creation is tracked for later owner-only teardown', () => {
  const r = simulate({ action: 'partial-namespace' });
  assert.equal(r.verdict, '[9]');
  assert.equal(r.namespace, 'present');
  assert.doesNotMatch(r.trace, /ip netns del ml9/);
});

test('client index zero used throughout real MEDIA-11 scenarios remains supported', () => {
  const r = simulate({ action: 'zero-index-client' });
  assert.equal(r.verdict, '[0]');
  assert.match(r.trace, /ip netns add ml0/);
  assert.doesNotMatch(r.trace, /ip netns del ml0/);
});
