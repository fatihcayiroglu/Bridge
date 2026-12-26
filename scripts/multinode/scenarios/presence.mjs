// Being seen, on several devices of one person at different nodes: every device shows the same choice, others see it at every
// node, and somebody who appears offline is not given away by connecting, leaving, coming back or a node that restarts.

import { register, login, request, connectSocket, nextEvent, collect, mutate, makeServer } from '../lib/client.mjs';

const choose = (socket, status) => new Promise((resolve) => {
  const late = setTimeout(() => resolve({ ok: false, code: 'NO_ANSWER' }), 6_000);
  socket.emit('status:update', { status }, (answer) => { clearTimeout(late); resolve(answer); });
});
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function run({ cluster, record }) {
  const [A, B, C] = ['A', 'B', 'C'].map((n) => cluster.nodeUrl(n));
  const check = (id, name, good, detail) => record(id, name, good ? 'PASS' : 'FAIL', typeof detail === 'string' ? detail : JSON.stringify(detail));

  const ada = await register(A, 'pres');
  const other = await register(B, 'seer');
  const { serverId } = await makeServer(B, other, [ada]);
  const watcher = await connectSocket(C, other.token);
  const seen = [];
  watcher.on('user:status', (p) => { if (p.userId === ada.id) seen.push(p.status); });
  const looks = async (base) => {
    const r = await request(base, 'GET', `/api/servers/${serverId}/members`, { token: other.token });
    const list = Array.isArray(r.body) ? r.body : r.body?.members ?? [];
    const row = list.find((m) => (m.userId ?? m._id ?? m.user?._id) === ada.id);
    return row ? row.status ?? row.user?.status : `HTTP ${r.status}, not listed`;
  };
  const everywhere = async () => [await looks(A), await looks(B), await looks(C)];
  const all = (list, value) => list.length > 0 && list.every((v) => v === value);

  const second = await login(B, ada);
  const phone = await connectSocket(A, ada.token);
  const desk = await connectSocket(B, second.token);
  await pause(500);
  check('PRES-01', 'a person who connects is seen online from every node', all(await everywhere(), 'online') && seen.includes('online'), { at: await everywhere(), seen });

  // ── one device chooses, the other one and everybody else follow ───────────
  let told = nextEvent(desk, 'me:changed', (p) => p.presenceStatus === 'dnd');
  const dnd = await choose(phone, 'dnd');
  const heard = await told;
  await pause(300);
  check('PRES-02', 'a choice made on A reaches the other device on B and others on C', dnd.ok && heard?.presenceStatus === 'dnd' && seen.at(-1) === 'dnd', { dnd, heard: heard?.presenceStatus, seen });

  told = nextEvent(desk, 'me:changed', (p) => p.displayName === 'Ada on A');
  const named = await mutate(A, 'PATCH', '/api/me', ada.token, { displayName: 'Ada on A' });
  check('PRES-03', 'a new name reaches the other device', named.status === 200 && (await told) !== null, `PATCH ${named.status}`);

  const refused = [];
  for (const displayName of ['   ', 'x'.repeat(33)]) refused.push((await mutate(B, 'PATCH', '/api/me', ada.token, { displayName })).body?.code);
  check('PRES-04', 'names the page refuses are refused by the server too', refused.join() === 'DISPLAY_NAME_EMPTY,DISPLAY_NAME_TOO_LONG', refused);

  // ── appearing offline ─────────────────────────────────────────────────────
  await choose(phone, 'offline');
  await pause(400);
  check('PRES-05', 'appearing offline: offline for others at every node', all(await everywhere(), 'offline') && seen.at(-1) === 'offline', { at: await everywhere(), seen });

  seen.length = 0;
  const third = await login(C, ada);
  const tablet = await connectSocket(C, third.token);
  const stillMine = await request(C, 'GET', '/api/me', { token: third.token });
  tablet.close();
  phone.close();
  await pause(700);
  const again = await connectSocket(A, ada.token);
  await pause(700);
  check('PRES-06', 'signing in, connecting, leaving and coming back tell others nothing', seen.length === 0 && all(await everywhere(), 'offline'), { seen, at: await everywhere() });
  check('PRES-07', 'the choice is still there on a new device', (stillMine.body?.user ?? stillMine.body)?.presenceStatus === 'offline', (stillMine.body?.user ?? stillMine.body)?.presenceStatus);

  await cluster.killNode('A', 'SIGTERM');
  await cluster.startNode('A');
  const own = connectSocket(A, ada.token);
  const back = await own;
  await pause(700);
  check('PRES-08', 'it survives the restart of a node and the new connection to it', seen.length === 0 && all(await everywhere(), 'offline'), { seen, at: await everywhere() });

  // ── shown again, hidden through the other setting ─────────────────────────
  await choose(desk, 'online');
  await pause(500);
  check('PRES-09', 'choosing online shows the person at every node again', all(await everywhere(), 'online') && seen.at(-1) === 'online', { at: await everywhere(), seen });
  told = nextEvent(back, 'me:changed', (p) => p.presenceVisibility === 'hidden');
  const hide = await mutate(C, 'PATCH', '/api/me', ada.token, { presenceVisibility: 'hidden' });
  const followed = await told;
  await pause(400);
  check('PRES-10', 'hiding at C, without a connection there, counts at once everywhere', hide.status === 200 && followed !== null && all(await everywhere(), 'offline') && seen.at(-1) === 'offline', { at: await everywhere(), seen });
  seen.length = 0;
  await choose(desk, 'idle');
  await pause(400);
  check('PRES-11', 'while hidden, another status is stored but not shown', seen.length === 0 && all(await everywhere(), 'offline'), { seen });
  await mutate(A, 'PATCH', '/api/me', ada.token, { presenceVisibility: 'visible' });
  await pause(500);
  check('PRES-12', 'shown again with the status chosen meanwhile', all(await everywhere(), 'idle') && seen.at(-1) === 'idle', { at: await everywhere(), seen });

  // ── two devices at the same moment ────────────────────────────────────────
  const apart = [];
  for (let i = 0; i < 20; i += 1) {
    const devices = [collect(back, 'me:changed', () => true, 700), collect(desk, 'me:changed', () => true, 700)];
    await Promise.all([choose(back, i % 2 ? 'offline' : 'dnd'), choose(desk, i % 2 ? 'online' : 'offline')]);
    await Promise.all(devices);
    const mine = await request(B, 'GET', '/api/me', { token: ada.token });
    const stored = (mine.body?.user ?? mine.body)?.presenceStatus;
    const shown = await everywhere();
    if (!all(shown, stored) || seen.at(-1) !== stored) apart.push({ i, stored, shown, last: seen.at(-1) });
  }
  check('PRES-13', 'two devices choosing at once: what is stored is what others see (20 times)', apart.length === 0, apart);

  // ── the last connection goes ──────────────────────────────────────────────
  await choose(desk, 'online');
  await pause(300);
  back.close();
  await pause(500);
  const oneLeft = await everywhere();
  desk.close();
  await pause(900);
  check('PRES-14', 'one device leaving changes nothing, the last one ends it', all(oneLeft, 'online') && all(await everywhere(), 'offline') && seen.at(-1) === 'offline', { oneLeft, at: await everywhere() });
  for (const s of [watcher, again]) s.close();
}
