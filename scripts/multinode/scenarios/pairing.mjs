// A new device let in by one that is signed in, with every request at another node: what counts at one node counts at all of
// them, an answer survives the restart of a node, and nobody else can collect, answer twice, or guess without end.
// The limits are the ones of production; every simulated device has an address of its own, as behind a load balancer.

import { register, login, request, connectSocket, nextEvent, mutate, csrfToken, fakeIp } from '../lib/client.mjs';

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const WAIT_MS = 121_000;

export async function run({ cluster, record }) {
  const [A, B, C] = ['A', 'B', 'C'].map((n) => cluster.nodeUrl(n));
  const check = (id, name, good, detail) => record(id, name, good ? 'PASS' : 'FAIL', typeof detail === 'string' ? detail : JSON.stringify(detail));
  const begin = async (base, body = {}, ip = fakeIp()) => (await request(base, 'POST', '/api/pair/begin', { body, ip })).body;
  const collect = (base, secret, ip = fakeIp()) => request(base, 'POST', '/api/pair/collect', { body: { secret }, ip });
  // One token for all requests of a session, as in the clients: getting them is limited too.
  const answer = async (base, who, what, body, step) => {
    who.csrf ??= await csrfToken(base, who.token);
    return request(base, 'POST', `/api/pair/${what}`, { token: who.token, csrf: who.csrf, body, headers: step && { 'X-Bridge-Step-Up': step } });
  };

  const owner = await register(A, 'pair');
  const stranger = await register(B, 'strg');
  const proofOf = async (who) => {
    const got = await mutate(A, 'POST', '/api/step-up/password', who.token, { password: who.password, scope: 'account-security' });
    return got.body?.stepUp?.token;
  };
  const [proof, foreign] = [await proofOf(owner), await proofOf(stranger)];
  check('PAIR-00', 'both accounts proved who they are', !!proof && !!foreign, { proof: !!proof, foreign: !!foreign });
  /** Look and allow, as a client does. */
  const allow = async (base, who, code, step) => {
    const seen = await answer(base, who, 'look', { code });
    return answer(base, who, 'allow', { code, request: seen.body?.request }, step);
  };

  // ── asked at A, looked at B, allowed at C, collected at B ─────────────────
  const live = await connectSocket(C, owner.token);
  const warned = nextEvent(live, 'account:notice', (p) => p.kind === 'device_paired', 8_000);
  const first = await begin(A);
  const waiting = await collect(B, first.secret);
  const seen = await answer(B, owner, 'look', { code: first.code });
  const bare = await answer(C, owner, 'allow', { code: first.code, request: seen.body.request });
  const allowed = await answer(C, owner, 'allow', { code: first.code, request: seen.body.request }, proof);
  const got = await collect(B, first.secret);
  const mine = got.body?.token && await request(A, 'GET', '/api/me', { token: got.body.token });
  check('PAIR-01', 'asked at A, seen at B, allowed at C, collected at B: signed in as the owner', waiting.status === 202 && allowed.status === 200 && got.status === 200
    && (mine.body?.user ?? mine.body)?._id === owner.id, { waiting: waiting.status, allowed: allowed.status, got: got.status, me: mine?.status });
  check('PAIR-02', 'without a fresh proof nothing is allowed', bare.status === 403 && bare.body?.error === 'STEP_UP_REQUIRED', { status: bare.status, error: bare.body?.error });
  check('PAIR-03', 'the open session of the owner is told', (await warned) !== null, 'account:notice device_paired');
  check('PAIR-04', 'the owner is warned that the device is in another network, and no address is said', seen.body.otherNetwork === true && !JSON.stringify(seen.body).includes('198.51.'), { ...seen.body });
  check('PAIR-05', 'the new session gets no proof for protected actions', got.body?.stepUp === undefined, Object.keys(got.body ?? {}));
  const twice = [await collect(A, first.secret), await collect(C, first.secret), await allow(A, owner, first.code, proof)].map((r) => r.status);
  check('PAIR-06', 'neither half works a second time at any node', twice.every((s) => s === 410), twice);

  const held = await begin(A);
  const mineFirst = await answer(B, owner, 'look', { code: held.code });
  const others = [await answer(A, stranger, 'look', { code: held.code }), await answer(C, stranger, 'allow', { code: held.code, request: mineFirst.body.request }, foreign), await answer(B, stranger, 'refuse', { code: held.code })];
  const told = await collect(C, held.secret);
  check('PAIR-17', 'the first session that opens a code keeps it at every node, and the new device is told that it was opened', others.every((r) => r.status === 409 && r.body?.code === 'PAIRING_TAKEN') && told.status === 202 && told.body.read === true, { others: others.map((r) => r.status), told: told.body });

  // ── the session that was given ends at once when the owner ends it ────────
  const list = await request(B, 'GET', '/api/me/sessions', { token: owner.token });
  const other = list.body.sessions.find((s) => !s.current && s.client === 'chrome/windows' && s.id !== undefined && !s.current);
  const ended = await mutate(B, 'DELETE', `/api/me/sessions/${other?.id}`, owner.token, {});
  const after = await Promise.all([A, B, C].map((n) => request(n, 'GET', '/api/me', { token: got.body.token })));
  check('PAIR-07', 'ended by the owner at B, the new session is refused at every node at once', ended.status === 200 && after.every((r) => r.status === 401), { ended: ended.status, after: after.map((r) => r.status) });

  // ── at the same moment ────────────────────────────────────────────────────
  const races = [];
  for (let i = 0; i < 8; i += 1) {
    const asked = await begin(A);
    const who = [owner, stranger][i % 2] && await answer(B, i % 2 ? stranger : owner, 'look', { code: asked.code });
    const body = { code: asked.code, request: who.body.request };
    const answers = await Promise.all([answer(A, owner, 'allow', body, proof), answer(B, stranger, 'allow', body, foreign)]);
    const collected = await Promise.all([A, B, C].map((n) => collect(n, asked.secret)));
    const won = answers.findIndex((r) => r.status === 200);
    const ins = collected.filter((r) => r.status === 200);
    const id = ins[0]?.body?.user?._id;
    if (answers.filter((r) => r.status === 200).length !== 1 || ins.length !== 1 || id !== [owner, stranger][won]?.id) races.push({ i, answers: answers.map((r) => r.status), collected: collected.map((r) => r.status) });
  }
  check('PAIR-08', 'two people allow and three nodes collect at once: one answer, one session, of the one who was first (8 times)', races.length === 0, races);

  // ── giving up, replacing, somebody else's code ────────────────────────────
  const old = await begin(A);
  const next = await begin(B, { previous: old.secret });
  const gone = [(await answer(C, stranger, 'look', { code: old.code })).status, (await collect(C, old.secret)).status];
  check('PAIR-09', 'a new code asked for at B ends the one from A', gone.every((s) => s === 410) && next.code !== old.code, gone);
  const claims = await Promise.all([next.code, 'x'.repeat(43), next.link].map((secret) => collect(A, secret)));
  await request(A, 'POST', '/api/pair/cancel', { body: { secret: next.code }, ip: fakeIp() });
  const still = await collect(B, next.secret);
  check('PAIR-10', 'whoever only has the code or the link can neither collect nor cancel', claims.every((r) => r.status === 410) && still.status === 202, { claims: claims.map((r) => r.status), still: still.status });
  const nobody = await request(A, 'POST', '/api/pair/look', { body: { code: next.code }, ip: fakeIp() });
  check('PAIR-11', 'without a session nobody can look a code up', nobody.status === 401, nobody.status);

  // ── a node restarts between the question and the answer ───────────────────
  const guest = await register(C, 'rest');
  const guestProof = await proofOf(guest);
  const through = await begin(A);
  await cluster.killNode('A', 'SIGKILL');
  const down = await collect(A, through.secret).then((r) => r.status, () => 'unreachable');
  const let1 = await allow(B, guest, through.code, guestProof);
  await cluster.startNode('A');
  const back = await collect(A, through.secret);
  check('PAIR-12', 'a node that is killed and started again hands over what was allowed meanwhile', down === 'unreachable' && let1.status === 200 && back.status === 200, { down, allowed: let1.status, back: back.status });

  // ── signed out before it is collected ─────────────────────────────────────
  const late = await login(A, guest, fakeIp());
  const again = { ...guest, token: late.token, csrf: undefined };
  const lateProof = await proofOf(again);
  const unfetched = await begin(A);
  const ok = await allow(B, again, unfetched.code, lateProof);
  await mutate(C, 'POST', '/api/logout-all', guest.token, {});
  const lost = await collect(A, unfetched.secret);
  check('PAIR-13', 'signing out everywhere takes a permission back that was not used yet', ok.status === 200 && lost.status === 410, { ok: ok.status, lost: lost.status });

  // ── limits ────────────────────────────────────────────────────────────────
  const guesser = await register(B, 'gues');
  const guesses = [];
  for (let i = 0; i < 24; i += 1) guesses.push((await answer([A, B, C][i % 3], guesser, 'look', { code: 'BCDFGHJK' })).status);
  check('PAIR-14', 'guessing codes ends after 20 tries, counted over all nodes', guesses.indexOf(429) === 20 && guesses.slice(20).every((s) => s === 429), guesses.join());
  const one = fakeIp(), many = [];
  for (let i = 0; i < 12; i += 1) many.push((await request([A, B, C][i % 3], 'POST', '/api/pair/begin', { body: {}, ip: one })).status);
  check('PAIR-15', 'an address gets ten codes in five minutes', many.indexOf(429) === 10, many.join());

  // ── time ──────────────────────────────────────────────────────────────────
  const short = await begin(B);
  const at = Date.now();
  await pause(30_000);
  const half = await collect(C, short.secret);
  await pause(WAIT_MS - (Date.now() - at));
  const end = await collect(C, short.secret);
  const looker = await register(C, 'look');
  const tooLate = await answer(A, looker, 'look', { code: short.code });
  check('PAIR-16', 'the server says how long it is valid, and after two minutes both halves are worth nothing', half.body?.seconds >= 85 && half.body?.seconds <= 91 && end.status === 410 && tooLate.status === 410, { half: half.body, end: end.status, look: tooLate.status });
  live.close();
}
