/**
 * 8-Ball Pool 3D — two players, sixteen balls with elastic collisions, cushion
 * rebounds, six pockets and the standard group / foul / eight-ball rules.
 * The server simulates every shot; clients send only aim, power and, when they
 * have ball-in-hand, a proposed cue-ball position that the server validates.
 */
import { at, collideCircles, dist, exactKeys, finiteIn, len, round4 } from './kit.mjs';
import { ball, box, cyl } from './scene.mjs';
import { cos, sin } from './trig.mjs';
export const TABLE = Object.freeze({ w: 20, d: 10, r: 0.26, pocketR: 0.55 });
const POCKETS = Object.freeze([
    { x: 0, z: 0 }, { x: 10, z: -0.1 }, { x: 20, z: 0 }, { x: 0, z: 10 }, { x: 10, z: 10.1 }, { x: 20, z: 10 },
]);
const FRICTION = 4.5; // cloth rolling resistance; a full-power break settles in ~5 s
const MAX_SPEED = 22;
const SUBSTEPS = 8;
const HEAD = { x: 5, z: 5 };
const groupOf = (n) => n === 0 ? 'cue' : n === 8 ? 'eight' : n < 8 ? 'solids' : 'stripes';
export function rack(rng) {
    const balls = [{ n: 0, pos: { ...HEAD }, vel: { x: 0, z: 0 }, potted: false }];
    // Standard rule: 8 in the middle, one solid and one stripe in the back corners.
    const others = rng.shuffle([1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]);
    const spacing = TABLE.r * 2.02;
    const slots = [];
    for (let row = 0; row < 5; row++)
        for (let k = 0; k <= row; k++) {
            slots.push({ x: 14 + row * spacing * cos(Math.PI / 6), z: 5 + (k - row / 2) * spacing });
        }
    const order = [];
    let o = 0;
    for (let i = 0; i < 15; i++) {
        if (i === 4)
            order.push(8);
        else
            order.push(at(others, o++));
    }
    // Ensure the back corners (slots 10 and 14) hold one of each group.
    const a = at(order, 10), b = at(order, 14);
    if (groupOf(a) === groupOf(b)) {
        const swapIdx = order.findIndex((n, i) => i !== 10 && i !== 14 && n !== 8 && groupOf(n) !== groupOf(a));
        [order[14], order[swapIdx]] = [at(order, swapIdx), at(order, 14)];
    }
    order.forEach((n, i) => balls.push({ n, pos: { ...at(slots, i) }, vel: { x: 0, z: 0 }, potted: false }));
    return balls;
}
function shooter(s) { return at(s.players, s.turn); }
function opponent(s) { return at(s.players, 1 - s.turn); }
function remaining(s, g) { return s.balls.filter(b => !b.potted && groupOf(b.n) === g).length; }
function step(s, dt) {
    const h = dt / SUBSTEPS;
    const live = s.balls.filter(b => !b.potted);
    let moving = false;
    for (let k = 0; k < SUBSTEPS; k++) {
        for (const b of live) {
            if (b.potted)
                continue;
            const sp = len(b.vel);
            if (sp > 0) {
                const ns = Math.max(0, sp - FRICTION * h);
                b.vel.x *= ns / sp;
                b.vel.z *= ns / sp;
            }
            b.pos.x += b.vel.x * h;
            b.pos.z += b.vel.z * h;
        }
        for (let i = 0; i < live.length; i++)
            for (let j = i + 1; j < live.length; j++) {
                const a = at(live, i), c = at(live, j);
                if (a.potted || c.potted)
                    continue;
                if (collideCircles(a.pos, a.vel, c.pos, c.vel, TABLE.r, TABLE.r, 0.96)) {
                    if (s.firstContact === null && (a.n === 0 || c.n === 0))
                        s.firstContact = a.n === 0 ? c.n : a.n;
                }
            }
        for (const b of live) {
            if (b.potted)
                continue;
            if (POCKETS.some(p => dist(p, b.pos) < TABLE.pocketR)) {
                b.potted = true;
                b.vel = { x: 0, z: 0 };
                s.pottedThisShot.push(b.n);
                continue;
            }
            let rail = false;
            if (b.pos.x < TABLE.r) {
                b.pos.x = TABLE.r;
                b.vel.x = Math.abs(b.vel.x) * 0.8;
                rail = true;
            }
            if (b.pos.x > TABLE.w - TABLE.r) {
                b.pos.x = TABLE.w - TABLE.r;
                b.vel.x = -Math.abs(b.vel.x) * 0.8;
                rail = true;
            }
            if (b.pos.z < TABLE.r) {
                b.pos.z = TABLE.r;
                b.vel.z = Math.abs(b.vel.z) * 0.8;
                rail = true;
            }
            if (b.pos.z > TABLE.d - TABLE.r) {
                b.pos.z = TABLE.d - TABLE.r;
                b.vel.z = -Math.abs(b.vel.z) * 0.8;
                rail = true;
            }
            if (rail && s.firstContact !== null)
                s.railAfterContact = true;
        }
    }
    for (const b of live) {
        if (len(b.vel) < 0.03)
            b.vel = { x: 0, z: 0 };
        else
            moving = true;
    }
    return moving;
}
/** Applies the rules once every ball has stopped. Exported for unit tests. */
export function resolveShot(s) {
    const me = shooter(s);
    const mine = s.groups[me] ?? null;
    const potted = s.pottedThisShot;
    const cuePotted = potted.includes(0);
    const eightPotted = potted.includes(8);
    let foul = false;
    if (cuePotted)
        foul = true;
    if (s.firstContact === null)
        foul = true;
    else if (mine && groupOf(s.firstContact) !== mine && !(groupOf(s.firstContact) === 'eight' && remaining(s, mine) === 0))
        foul = true;
    else if (!mine && s.firstContact === 8)
        foul = true;
    if (!foul && potted.length === 0 && !s.railAfterContact && !s.breakShot)
        foul = true;
    if (eightPotted) {
        const cleared = mine !== null && remaining(s, mine) === 0;
        // Potting the eight early, or with a foul, loses the frame.
        s.winner = cleared && !foul && !s.breakShot ? me : opponent(s);
        if (s.breakShot && !foul) {
            // Eight on the break: re-spot it instead of ending the frame.
            const eight = s.balls.find(b => b.n === 8);
            eight.potted = false;
            eight.pos = { x: 15, z: 5 };
            s.winner = null;
        }
        else {
            s.done = true;
            s.event = `${s.winner} wins`;
            return;
        }
    }
    const objectPots = potted.filter(n => n !== 0 && n !== 8);
    if (!mine && !foul && objectPots.length > 0 && !s.breakShot) {
        const g = groupOf(at(objectPots, 0));
        s.groups[me] = g;
        s.groups[opponent(s)] = g === 'solids' ? 'stripes' : 'solids';
    }
    const ownPotted = objectPots.some(n => s.groups[me] ? groupOf(n) === s.groups[me] : true);
    if (cuePotted) {
        const cue = at(s.balls, 0);
        cue.potted = false;
        cue.pos = { ...HEAD };
        cue.vel = { x: 0, z: 0 };
    }
    if (foul) {
        // After the swap the shooter is the opponent of the player who fouled: they have ball in hand.
        s.turn = 1 - s.turn;
        s.ballInHand = true;
        s.event = `foul by ${me}: ${shooter(s)} has ball in hand`;
    }
    else if (ownPotted) {
        s.event = `${me} continues`;
    }
    else {
        s.turn = 1 - s.turn;
        s.event = `${shooter(s)} to shoot`;
    }
    s.breakShot = false;
}
export const poolGame = {
    id: 'eight-ball-pool', title: '8-Ball Pool 3D', minPlayers: 2, maxPlayers: 2, realtime: true, maxInputsPerSecond: 4,
    create(players, rng) {
        return { players: rng.shuffle([...players]), turn: 0, balls: rack(rng), groups: Object.fromEntries(players.map(p => [p, null])),
            ballInHand: false, moving: false, firstContact: null, pottedThisShot: [], railAfterContact: false, winner: null, done: false,
            event: 'break', breakShot: true };
    },
    parseInput(raw) {
        if (exactKeys(raw, ['kind', 'angle', 'power']) && raw.kind === 'shot' && finiteIn(raw.angle, -Math.PI * 4, Math.PI * 4) && finiteIn(raw.power, 0.02, 1)) {
            return { kind: 'shot', angle: raw.angle, power: raw.power };
        }
        if (exactKeys(raw, ['kind', 'x', 'z']) && raw.kind === 'place' && finiteIn(raw.x, 0, TABLE.w) && finiteIn(raw.z, 0, TABLE.d)) {
            return { kind: 'place', x: raw.x, z: raw.z };
        }
        return null;
    },
    apply(s, player, input) {
        if (s.done)
            throw new Error('round_finished');
        if (s.moving)
            throw new Error('ball_in_motion');
        if (shooter(s) !== player)
            throw new Error('wrong_turn');
        const cue = at(s.balls, 0);
        if (input.kind === 'place') {
            if (!s.ballInHand)
                throw new Error('no_ball_in_hand');
            const p = { x: input.x, z: input.z };
            if (p.x < TABLE.r || p.x > TABLE.w - TABLE.r || p.z < TABLE.r || p.z > TABLE.d - TABLE.r
                || s.balls.some(b => b.n !== 0 && !b.potted && dist(b.pos, p) < TABLE.r * 2.05)
                || POCKETS.some(k => dist(k, p) < TABLE.pocketR + TABLE.r))
                throw new Error('illegal_placement');
            cue.pos = p;
            return;
        }
        const speed = input.power * MAX_SPEED;
        cue.vel = { x: cos(input.angle) * speed, z: sin(input.angle) * speed };
        s.ballInHand = false;
        s.moving = true;
        s.firstContact = null;
        s.pottedThisShot = [];
        s.railAfterContact = false;
    },
    tick(s, dt) {
        if (!s.moving)
            return;
        if (step(s, dt))
            return;
        s.moving = false;
        resolveShot(s);
    },
    remove(s, player) {
        if (s.done)
            return;
        s.done = true;
        s.winner = s.players.find(p => p !== player) ?? null;
        s.event = `${player} left`;
    },
    result(s) {
        const scores = Object.fromEntries(s.players.map(p => [p, s.groups[p] ? 7 - remaining(s, s.groups[p]) : 0]));
        return s.done ? { finished: true, winners: s.winner ? [s.winner] : [], scores, reason: 'eight_ball' } : { finished: false, winners: [], scores };
    },
    view(s, viewer) {
        return { players: [...s.players], shooter: shooter(s), groups: { ...s.groups }, ballInHand: s.ballInHand, moving: s.moving,
            event: s.event, viewer, balls: s.balls.filter(b => !b.potted).map(b => ({ n: b.n, x: round4(b.pos.x), z: round4(b.pos.z) })) };
    },
};
const BALL_COLORS = [[0.98, 0.95, 0.85], [0.95, 0.8, 0.1], [0.1, 0.3, 0.85], [0.85, 0.15, 0.1], [0.4, 0.15, 0.6], [0.95, 0.45, 0.1], [0.1, 0.55, 0.25], [0.5, 0.1, 0.1], [0.05, 0.05, 0.05]];
export function poolBallColor(n) { return n <= 8 ? at(BALL_COLORS, n) : at(BALL_COLORS, n - 8); }
export function poolScene(v) {
    const prims = [box(10, -0.6, 5, 20, 1, 10, [0.1, 0.45, 0.28]),
        box(10, -0.3, -0.5, 21.4, 0.6, 1, [0.4, 0.22, 0.1]), box(10, -0.3, 10.5, 21.4, 0.6, 1, [0.4, 0.22, 0.1]),
        box(-0.5, -0.3, 5, 1, 0.6, 10, [0.4, 0.22, 0.1]), box(20.5, -0.3, 5, 1, 0.6, 10, [0.4, 0.22, 0.1])];
    for (const p of POCKETS)
        prims.push(cyl(p.x, -0.08, p.z, TABLE.pocketR * 2, 0.04, [0.02, 0.02, 0.02]));
    for (const b of v.balls) {
        prims.push(ball(b.x, TABLE.r, b.z, TABLE.r * 2, poolBallColor(b.n)));
        if (b.n > 8)
            prims.push(box(b.x, TABLE.r, b.z, TABLE.r * 2.05, TABLE.r * 0.7, TABLE.r * 0.9, [0.98, 0.95, 0.88]));
    }
    const cue = v.balls.find(b => b.n === 0);
    const g = v.groups[v.viewer];
    return { prims, focus: cue ? { x: cue.x, y: 0, z: cue.z } : { x: 10, y: 0, z: 5 }, zoom: 15,
        hud: [`Shooter: ${v.shooter}${v.shooter === v.viewer ? ' (you)' : ''}`, v.players.includes(v.viewer) ? `Your group: ${g ?? 'open table'}` : 'Spectating', v.ballInHand && v.shooter === v.viewer ? 'Ball in hand: click the cloth to place, then shoot' : v.event] };
}
