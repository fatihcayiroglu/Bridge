import test from 'node:test';
import assert from 'node:assert/strict';
import { MINI_GAMES, SOCIAL_ROOM, ACTIVITIES_V2_PRODUCTION_ENABLED, getMiniGame } from '../catalog.ts';
import { MiniGolfRound, STARTER_COURSE, validateGolfCourse } from '../mini-golf.ts';
import { SocialRoom } from '../social-room.ts';

const openCourse = () => ({ ...STARTER_COURSE, tee: { ...STARTER_COURSE.tee }, cup: { ...STARTER_COURSE.cup }, obstacles: [] });
const makeRound = (course = openCourse()) => new MiniGolfRound('room_1', course, ['alice', 'bob']);
const fail = (fn, message) => assert.throws(fn, message);

// Catalog contracts (not a claim of 10 shipped experiences).
test('catalog has exactly ten unique, scoped 3D mini-games', () => {
  assert.equal(MINI_GAMES.length, 10);
  assert.equal(new Set(MINI_GAMES.map(g => g.id)).size, 10);
  for (const game of MINI_GAMES) {
    assert.equal(game.renderer, '3d');
    assert.ok(game.minPlayers >= 2 && game.maxPlayers >= game.minPlayers);
    assert.ok(game.maxPlayers <= 16);
    assert.ok(Object.isFrozen(game));
  }
});
test('3D social room is not mistakenly the eleventh game', () => {
  assert.equal(SOCIAL_ROOM.id, 'social-room');
  assert.equal(getMiniGame('social-room'), undefined);
});
test('only Mini Golf has staged core; no activity-v2 feature is production-enabled', () => {
  assert.deepEqual(MINI_GAMES.filter(g => g.stage === 'staged-core').map(g => g.id), ['mini-golf']);
  assert.equal(ACTIVITIES_V2_PRODUCTION_ENABLED, false);
  assert.equal(getMiniGame('mini-golf')?.title, 'Mini Golf 3D');
  assert.equal(getMiniGame('unknown'), undefined);
});

test('mini-golf initial state is server-defined; round starts with first authenticated player', () => {
  const s = makeRound().snapshot;
  assert.equal(s.version, 0);
  assert.equal(s.currentPlayerId, 'alice');
  assert.equal(s.finished, false);
  assert.equal(s.players.length, 2);
  assert.deepEqual(s.players[0].ball, { x: 1, y: 5 });
});
test('mini-golf shot is turn-bound and revision-bound, rejecting replay and impersonation', () => {
  const round = makeRound();
  fail(() => round.shoot('bob', 0, { x: 3, y: 0 }), /wrong_turn/);
  round.shoot('alice', 0, { x: 3, y: 0 });
  fail(() => round.shoot('bob', 0, { x: 3, y: 0 }), /stale_version/);
  fail(() => round.shoot('alice', 1, { x: 3, y: 0 }), /wrong_turn/);
  assert.equal(round.shoot('bob', 1, { x: 3, y: 0 }).version, 2);
});
test('mini-golf assigns strokes and calculates positions on authority, not from client score', () => {
  const r = makeRound();
  const shot = r.shoot('alice', 0, { x: 3, y: -1 });
  assert.equal(shot.players[0].strokes, 1);
  assert.deepEqual(shot.players[0].ball, { x: 4, y: 4 });
  assert.equal(shot.currentPlayerId, 'bob');
});
test('mini-golf finishes a clear hole and skips finished players', () => {
  const r = makeRound();
  r.shoot('alice', 0, { x: 8, y: 0 });
  r.shoot('bob', 1, { x: 8, y: 0 });
  r.shoot('alice', 2, { x: 8, y: 0 });
  r.shoot('bob', 3, { x: 8, y: 0 });
  const a = r.shoot('alice', 4, { x: 1, y: 0 });
  assert.equal(a.players[0].holed, true);
  assert.deepEqual(a.players[0].ball, { x: 18, y: 5 });
  assert.equal(a.currentPlayerId, 'bob');
  const b = r.shoot('bob', 5, { x: 1, y: 0 });
  assert.equal(b.finished, true);
  assert.equal(b.currentPlayerId, null);
  fail(() => r.shoot('bob', 6, { x: 1, y: 0 }), /round_finished/);
});
test('mini-golf stops at an obstacle rather than tunnelling through it', () => {
  const r = makeRound(STARTER_COURSE);
  const shot = r.shoot('alice', 0, { x: 8, y: 0 });
  assert.ok(shot.players[0].ball.x < 8);
  assert.ok(shot.players[0].ball.x > 7.8);
});
test('mini-golf never moves beyond the course boundary', () => {
  const r = makeRound();
  const shot = r.shoot('alice', 0, { x: -8, y: 0 });
  assert.ok(shot.players[0].ball.x >= 0);
});
test('mini-golf rejects malformed, extreme, non-finite or zero shots without changing state', () => {
  const r = makeRound();
  for (const shot of [{ x: NaN, y: 0 }, { x: Infinity, y: 0 }, { x: 0, y: 0 },
    { x: 8.01, y: 0 }, { x: 0.05, y: 0 }, null, { x: '4', y: 0 }]) {
    fail(() => r.shoot('alice', 0, shot), /invalid_shot/);
  }
  assert.equal(r.snapshot.version, 0);
  assert.equal(r.snapshot.players[0].strokes, 0);
});
test('mini-golf rejects invalid identities, duplicate players and invalid numbers of players', () => {
  for (const ids of [[], ['alice'], ['alice', 'alice'], ['alice', 'b@d'], Array(9).fill('same')]) {
    fail(() => new MiniGolfRound('room_1', openCourse(), ids), /invalid_session_or_players/);
  }
  fail(() => new MiniGolfRound('!bad', openCourse(), ['alice','bob']), /invalid_session_or_players/);
  fail(() => new MiniGolfRound(123, openCourse(), ['alice','bob']), /invalid_session_or_players/);
});
test('mini-golf rejects malformed courses and obstacles', () => {
  for (const course of [
    { ...openCourse(), id: 123 }, { ...openCourse(), width: Infinity }, { ...openCourse(), tee: { x: -1, y: 1 } },
    { ...openCourse(), cup: { x: 1, y: 5 } }, { ...openCourse(), cupRadius: Infinity },
    { ...openCourse(), obstacles: [{ x: 0, y: 0, width: 0, height: 3 }] },
    { ...openCourse(), obstacles: [{ x: 0, y: 4, width: 2, height: 2 }] },
    { ...openCourse(), obstacles: [{ x: 17, y: 4, width: 2, height: 2 }] },
  ]) {
    fail(() => validateGolfCourse(course), /invalid_(course|obstacle)/);
  }
});
test('mini-golf protects its own course and snapshot from caller mutations', () => {
  const course = openCourse();
  const r = makeRound(course);
  course.tee.x = 99;
  course.obstacles.push({ x: 4, y: 4, width: 2, height: 2 });
  const snapshot = r.snapshot;
  snapshot.players[0].ball.x = -200;
  const shot = r.shoot('alice', 0, { x: 1, y: 0 });
  assert.deepEqual(shot.players[0].ball, { x: 2, y: 5 });
});
test('mini-golf caps a player at twelve strokes and completes the round', () => {
  const r = makeRound();
  let s = r.snapshot;
  for (let i = 0; i < 24; i++) {
    // Overshoot toward a wall then bounce? A shot always counts even if blocked.
    s = r.shoot(s.currentPlayerId, s.version, { x: -3, y: 0 });
  }
  assert.equal(s.finished, true);
  assert.deepEqual(s.players.map(p => p.strokes), [12, 12]);
  assert.deepEqual(s.players.map(p => p.holed), [false, false]);
});

let time;
const makeRoom = () => { time = 1_000; return new SocialRoom('room_1', () => time); };
test('social room starts empty, joins authenticated users at unique safe spawns', () => {
  const room = makeRoom();
  room.join('alice');
  room.join('bob');
  const s = room.snapshot;
  assert.equal(s.avatars.length, 2);
  assert.notDeepEqual(s.avatars[0].position, s.avatars[1].position);
  assert.equal(s.revision, 2);
});
test('social room join is idempotent for same account', () => {
  const room = makeRoom();
  const once = room.join('alice');
  assert.deepEqual(room.join('alice'), once);
});
test('social room rejects identity spoof placeholders and unknown members', () => {
  const room = makeRoom();
  fail(() => room.join(''), /invalid_identity/);
  fail(() => room.join('a!'), /invalid_identity/);
  fail(() => room.join(123), /invalid_identity/);
  fail(() => new SocialRoom(123, () => time), /invalid_room/);
  fail(() => room.move('stranger', 1, { x: 0, z: 0 }), /not_a_member/);
});
test('social room admits at most 16 players, including on rejoin', () => {
  const room = makeRoom();
  for (let i = 0; i < 16; i++) room.join(`member_${i}`);
  fail(() => room.join('seventeenth'), /room_full/);
  room.leave('member_0');
  assert.equal(room.join('seventeenth').avatars.length, 16);
});
test('social room requires server time budget to move and denies speed hacks', () => {
  const room = makeRoom();
  const initial = room.join('alice').avatars[0].position;
  time += 100;
  fail(() => room.move('alice', 1, { x: initial.x + 2, z: initial.z }), /movement_too_fast/);
  const moved = room.move('alice', 1, { x: initial.x + 0.3, z: initial.z });
  assert.equal(moved.avatars[0].position.x, initial.x + 0.3);
  assert.equal(moved.avatars[0].sequence, 1);
});
test('social room rejects duplicate and out-of-order movement packets', () => {
  const room = makeRoom(); room.join('alice'); time += 100;
  const s = room.snapshot.avatars[0];
  room.move('alice', 7, s.position);
  time += 100;
  fail(() => room.move('alice', 7, s.position), /replayed_move/);
  fail(() => room.move('alice', 2, s.position), /replayed_move/);
});
test('social room rejects non-finite, outside-bounds, and malformed movement', () => {
  const room = makeRoom(); room.join('alice'); time += 1000;
  for (const invalid of [{ x: NaN, z: 0 }, { x: Infinity, z: 0 },
    { x: -17, z: 0 }, { x: 0, z: 17 }, null]) {
    fail(() => room.move('alice', 1, invalid), /invalid_position/);
  }
});
test('social room prevents input floods and clock rollback', () => {
  const room = makeRoom(); room.join('alice');
  const pos = room.snapshot.avatars[0].position;
  fail(() => room.move('alice', 1, pos), /rate_limited/);
  time += 100; room.move('alice', 1, pos);
  time -= 1000;
  fail(() => room.move('alice', 2, pos), /invalid_clock/);
});
test('social room snapshots are copied and cannot corrupt authoritative state', () => {
  const room = makeRoom();
  const s = room.join('alice');
  s.avatars[0].position.x = 500;
  assert.ok(Math.abs(room.snapshot.avatars[0].position.x) <= 16);
});
test('social room leave and close revoke state; no stale moves after close', () => {
  const room = makeRoom(); room.join('alice'); room.join('bob');
  assert.equal(room.leave('bob').avatars.length, 1);
  room.close(); room.close();
  assert.equal(room.snapshot.avatars.length, 0);
  fail(() => room.join('bob'), /room_closed/);
  fail(() => room.move('alice', 1, { x: 0, z: 0 }), /room_closed/);
});
