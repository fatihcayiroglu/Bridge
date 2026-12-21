import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chown, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function runNativeWindow(candidate, base, native, binary) {
  const { mutate, register, request } = await import(pathToFileURL(join(candidate, 'scripts/multinode/lib/client.mjs')));
  const fixture = await register(base, 'gpui_window');
  const serverName = 'GPUI çalışma alanı';
  const target = 'native-evidence';
  const server = await mutate(base, 'POST', '/api/servers', fixture.token, { name: serverName });
  assert.ok(server.status < 300, 'create native GUI fixture community');
  const serverId = server.body._id ?? server.body.id;
  const path = `/api/servers/${serverId}/channels`;
  const channel = await mutate(base, 'POST', path, fixture.token, { name: target, type: 'text' });
  assert.ok(channel.status < 300, 'create native GUI target channel');
  const other = await mutate(base, 'POST', path, fixture.token, { name: 'native-other', type: 'text' });
  assert.ok(other.status < 300, 'create secondary channel');
  // D proposal (2026-12-02): a third channel holding more than one page of history (60 > 50),
  // seeded through the real socket send path, for the window's prevCursor paging check.
  const { seedHistory } = await import(pathToFileURL(join(native, 'prototypes/gpui-client/scripts/seed-history.mjs')));
  const seeded = await seedHistory(candidate, base, fixture, serverId, 60);

  const output = join(native, 'window-evidence');
  await mkdir(output, { mode: 0o750 });
  await chown(output, 1000, 1000);
  const resultPath = join(output, 'atspi');
  const driver = join(native, 'prototypes/gpui-client/scripts/atspi-evidence.py');
  await new Promise((resolve, reject) => {
    const child = spawn('setpriv', [
      '--reuid=1000', '--regid=1000', '--init-groups', 'env', '-u', 'LD_LIBRARY_PATH',
      'HOME=/home/fatih', 'USER=fatih', 'LANG=C.UTF-8', 'DISPLAY=:0', 'XDG_RUNTIME_DIR=/mnt/wslg/runtime-dir',
      'VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json',
      '/usr/bin/python3', driver, '--binary', binary, '--url', base, '--server', serverName,
      '--channel', target, '--results', resultPath, '--credentials-stdin',
      '--paging-channel', seeded.name, '--paging-count', String(seeded.count),
    ], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.once('error', reject);
    child.once('exit', (status, signal) => {
      if (status === 0) resolve();
      else reject(new Error(`Native WSLg evidence driver exited ${status ?? signal}. See ${resultPath}`));
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({ username: fixture.username, password: fixture.password }));
  });
  const evidence = JSON.parse(await readFile(join(resultPath, 'atspi-evidence.json'), 'utf8'));
  assert.equal(evidence.classification, 'PASS');
  assert.equal(typeof evidence.paging, 'object', `history paging ran: ${JSON.stringify(evidence.paging)}`);
  assert.ok(evidence.paging.rows >= seeded.count, 'all seeded rows reachable through prevCursor paging');
  assert.ok((evidence.keyboard_steps ?? []).length >= 10, 'keyboard navigation steps recorded');
  const channelId = channel.body._id ?? channel.body.id;
  const history = await request(base, 'GET', `/api/v1/channels/${channelId}/messages?limit=20`, { token: fixture.token });
  assert.equal(history.status, 200, 'confirm through the authenticated real-server history path');
  const rows = history.body.messages ?? history.body;
  assert.equal(rows.filter(row => row.content === evidence.message).length, 1, 'exact UI message persisted once');
  console.log(`GPUI_WSLG_ATSPI_PERSISTENCE_EXIT=0 ${resultPath}`);
}
