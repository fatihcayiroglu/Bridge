// Several accounts in one browser behind a load balancer: each request may land at another node, and no node keeps anything of its
// own about who waits. What one node ended does not go on at another.

import { register, request, connectSocket, nextEvent, mutate, fakeIp } from '../lib/client.mjs';

export async function run({ cluster, record }) {
  const [A, B, C] = ['A', 'B', 'C'].map((n) => cluster.nodeUrl(n));
  const check = (id, name, good, detail) => record(id, name, good ? 'PASS' : 'FAIL', JSON.stringify(detail));
  const ip = fakeIp();
  // A browser: what is set is kept, what is emptied is gone.
  const jar = {};
  const keep = (r) => { for (const [name, value] of Object.entries(r.cookies)) if (value) jar[name] = value; else delete jar[name]; return r; };
  const post = async (base, path, body = {}) => keep(await request(base, 'POST', `/api/refresh${path}`, { body, cookies: { ...jar }, ip }));
  const me = async (base, token) => { const r = await request(base, 'GET', '/api/me', { token }); return (r.body?.user ?? r.body)?._id; };
  const waiting = () => Object.keys(jar).filter((name) => /^bridge_refresh_/.test(name));

  const [one, two] = [await register(A, 'acca'), await register(B, 'accb')];
  jar.bridge_refresh = one.refresh;
  const parked = await post(B, '/park');
  check('ACC-01', 'signed in at A, set aside at B: no session is in use, one waits', parked.status === 200 && !jar.bridge_refresh && waiting().length === 1, { status: parked.status, waiting: waiting().length });
  jar.bridge_refresh = two.refresh;
  const list = await post(C, '/accounts');
  check('ACC-02', 'a third node knows both, the one in use first', list.body?.accounts?.map((a) => [a.id, a.active]).join() === [[two.id, true], [one.id, false]].join(), { count: list.body?.accounts?.length });
  const back = await post(A, '/switch', { account: one.id });
  check('ACC-03', 'changed at A, the token is good at C and is of the right account', back.status === 200 && await me(C, back.body.token) === one.id, { status: back.status });
  const wrong = await post(B, '', { account: two.id });
  const right = await post(C, '', { account: one.id });
  check('ACC-04', 'a page of the other account gets no token at any node, and nothing is used up by asking', wrong.status === 409 && wrong.body?.token === undefined && right.status === 200 && await me(B, right.body.token) === one.id, { wrong: wrong.status, right: right.status });

  // The sessions stay separate: what is ended for one is not ended for the other.
  const live = await connectSocket(C, two.token);
  const gone = nextEvent(live, 'disconnect', () => true, 8_000);
  const forgotten = await post(A, '/forget', { account: two.id });
  const [dead, alive] = [await request(B, 'GET', '/api/me', { token: two.token }), await me(B, right.body.token)];
  check('ACC-05', 'signed out here at A, the other account is refused at B at once and the one in use goes on', forgotten.status === 200 && dead.status === 401 && alive === one.id && !waiting().length, { forgotten: forgotten.status, dead: dead.status });
  check('ACC-06', 'its open connection at C is cut', (await gone) !== null, {});

  // Ended from another device while it waits.
  await post(B, '/park');
  const third = await register(C, 'accc');
  jar.bridge_refresh = third.refresh;
  const elsewhere = await request(A, 'POST', '/api/login', { body: { username: one.username, password: one.password }, ip: fakeIp() });
  const ended = await mutate(A, 'DELETE', '/api/me/sessions', elsewhere.body.token, {});
  const again = await post(C, '/switch', { account: one.id });
  const still = await post(A, '', { account: third.id });
  check('ACC-07', 'ended from another device at A, the waiting session opens nothing at C, and the one in use stays', ended.status === 200 && again.status === 401 && again.body?.code === 'ACCOUNT_SIGN_IN_AGAIN' && still.status === 200, { ended: ended.status, again: again.status, still: still.status });
}
