import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// Subprocess isolation: fake *only* ip/nft via PATH, no real netns/root access.
const netModule = new URL('./net.mjs', import.meta.url).href;
function networkCleanup({ ipMode = 'success', nftMode = 'success', aliasMode = 'success', ownedAlias = false, final = false, initial = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-net-clean-'));
  try {
    const bin = join(root, 'bin'); mkdirSync(bin);
    const ip = `#!/bin/sh
printf 'ip %s\\n' "$*" >> "$TRACE"
if [ "$1" = addr ] && [ "$2" = del ]; then
  if [ "$ALIAS_MODE" = fail ] || [ "$ALIAS_MODE" = sticky ]; then exit 1; fi
  printf '' > "$ALIAS_STATE"
  exit 0
fi
if [ "$1" = -o ] && [ "$2" = -4 ] && [ "$3" = addr ]; then
  [ "$ALIAS_MODE" = list-error ] && exit 5
  [ -s "$ALIAS_STATE" ] && printf '1: lo    inet 10.77.0.1/32 scope global lo\n'
  exit 0
fi
if [ "$1" = netns ] && [ "$2" = del ]; then
  if [ "$IP_MODE" = fail ] || [ "$IP_MODE" = sticky ]; then exit 1; fi
  printf '' > "$NETNS_STATE"
  exit 0
fi
if [ "$1" = netns ] && [ "$2" = list ]; then
  [ "$IP_MODE" = list-error ] && exit 5
  [ -s "$NETNS_STATE" ] && printf 'ml9 (id: 2)\\n'
  exit 0
fi
exit 9
`;
    const nft = `#!/bin/sh
printf 'nft %s\\n' "$*" >> "$TRACE"
if [ "$1" = delete ] && [ "$2" = table ]; then
  if [ "$NFT_MODE" = fail ] || [ "$NFT_MODE" = sticky ]; then exit 1; fi
  printf '' > "$NFT_STATE"
  exit 0
fi
if [ "$1" = list ] && [ "$2" = tables ]; then
  [ "$NFT_MODE" = list-error ] && exit 5
  [ -s "$NFT_STATE" ] && printf 'table inet medialab\\n'
  exit 0
fi
exit 9
`;
    writeFileSync(join(bin,'ip'),ip); writeFileSync(join(bin,'nft'),nft);
    chmodSync(join(bin,'ip'),0o755); chmodSync(join(bin,'nft'),0o755);
    const nsFile=join(root,'ns'), nftFile=join(root,'nft'), aliasFile=join(root,'alias'), trace=join(root,'trace');
    writeFileSync(nsFile,initial?'present':''); writeFileSync(nftFile,initial?'present':''); writeFileSync(aliasFile, ownedAlias?'present':'');
    const body = `import { Net } from ${JSON.stringify(netModule)};
const n = new Net(${JSON.stringify(root)});
// Keep the harness compatible with the pre-fix Net so a red test reflects cleanup behavior.
n.createdLoopbackAliases ??= new Set();
n.ownsFirewall = ${initial}; // simulate ownership only if the test created this table
n.clients.set(9,{ns:'ml9',links:new Map([['a',{proc:{kill:()=>true}}]])});
if (${ownedAlias}) n.createdLoopbackAliases.add('10.77.0.1');
try { n.down({final:${final}}); console.log(JSON.stringify({ok:true,remaining:[...n.clients.keys()],aliases:[...n.createdLoopbackAliases]})); }
catch { console.log(JSON.stringify({ok:false,remaining:[...n.clients.keys()],aliases:[...n.createdLoopbackAliases]})); }
`;
    const r=spawnSync(process.execPath,['--input-type=module','-e',body],{
      encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH,
        IP_MODE:ipMode,NFT_MODE:nftMode,ALIAS_MODE:aliasMode,NETNS_STATE:nsFile,NFT_STATE:nftFile,ALIAS_STATE:aliasFile,TRACE:trace},timeout:10000});
    assert.equal(r.status,0,r.stderr || r.stdout);
    return {out:JSON.parse(r.stdout.trim()),commands:readFileSync(trace,'utf8'),
      remainingNs:readFileSync(nsFile,'utf8'),remainingNft:readFileSync(nftFile,'utf8'),remainingAlias:readFileSync(aliasFile,'utf8')};
  } finally { rmSync(root,{recursive:true,force:true}); }
}

test('successful teardown verifies netns and nft postconditions',()=>{
  const r=networkCleanup();
  assert.equal(r.out.ok,true);
  assert.deepEqual(r.out.remaining,[]);
  assert.equal(r.remainingNs,''); assert.equal(r.remainingNft,'');
  assert.match(r.commands,/ip netns list/);
  assert.match(r.commands,/nft list tables/);
});
test('namespace deletion failure rejects shutdown and retains namespace for retry',()=>{
  const r=networkCleanup({ipMode:'fail'});
  assert.equal(r.out.ok,false);
  assert.deepEqual(r.out.remaining,[9]);
  assert.match(r.commands,/nft delete table inet medialab/);
});
test('firewall table deletion failure rejects shutdown even after namespace is gone',()=>{
  const r=networkCleanup({nftMode:'fail'});
  assert.equal(r.out.ok,false);
  assert.equal(r.remainingNs,'');
});
test('cannot declare success if netns state cannot be verified',()=>{
  assert.equal(networkCleanup({ipMode:'list-error'}).out.ok,false);
});
test('cannot declare success if nft state cannot be verified',()=>{
  assert.equal(networkCleanup({nftMode:'list-error'}).out.ok,false);
});
test('absent resources are idempotent success if verified absent',()=>{
  const r=networkCleanup({initial:false});
  assert.equal(r.out.ok,true);
});
test('resource still present despite claimed deletion is not success',()=>{
  const r=networkCleanup({ipMode:'sticky',nftMode:'sticky'});
  assert.equal(r.out.ok,false);
});

test('mid-run network reset preserves active SFU/TURN loopback aliases',()=>{
  const r=networkCleanup({ownedAlias:true, final:false});
  assert.equal(r.out.ok,true);
  assert.equal(r.remainingAlias,'present');
  assert.deepEqual(r.out.aliases,['10.77.0.1']);
  assert.doesNotMatch(r.commands,/ip addr del/);
});
test('final lab teardown removes only its own loopback alias',()=>{
  const r=networkCleanup({ownedAlias:true, final:true});
  assert.equal(r.out.ok,true);
  assert.equal(r.remainingAlias,'');
  assert.deepEqual(r.out.aliases,[]);
  assert.match(r.commands,/ip addr del 10\.77\.0\.1\/32 dev lo/);
});
test('unremovable loopback alias prevents final PASS and retains retry state',()=>{
  const r=networkCleanup({ownedAlias:true, final:true,aliasMode:'fail'});
  assert.equal(r.out.ok,false);
  assert.equal(r.remainingAlias,'present');
  assert.deepEqual(r.out.aliases,['10.77.0.1']);
});
test('unverifiable loopback removal prevents final PASS',()=>{
  const r=networkCleanup({ownedAlias:true, final:true,aliasMode:'list-error'});
  assert.equal(r.out.ok,false);
});
test('pre-existing loopback aliases are never removed by this lab',()=>{
  const r=networkCleanup({ownedAlias:false, final:true});
  assert.equal(r.out.ok,true);
  assert.doesNotMatch(r.commands,/ip addr del/);
});
