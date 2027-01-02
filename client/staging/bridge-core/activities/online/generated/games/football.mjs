/**
 * Mini Football — two balanced teams, player and ball physics, dribbling by
 * contact, kicks with cooldown and reach checks, goals, kickoff resets and a
 * match clock. Clients send stick input; "action" requests a kick.
 */
import { at, collideCircles, containCircle, dist, exactKeys, finiteIn, len, norm, parseStick, round4, steer, sub } from './kit.mjs';
import { avatar, ball, box } from './scene.mjs';
import { atan2 } from './trig.mjs';
export const PITCH = Object.freeze({ hw: 15, hd: 9, goalHalf: 2.5, goalDepth: 1.6 });
const PITCH_USUAL = PITCH;
const PLAYER_R = 0.6;
const BALL_R = 0.35;
const RUN = 6.5;
const ACCEL = 30;
const BALL_FRICTION = 4;
const KICK_SPEED = 15;
const KICK_REACH = PLAYER_R + BALL_R + 0.45;
const KICK_COOLDOWN = 0.4;
const MATCH_SECONDS = 180;
const KICKOFF_PAUSE = 2;
/**
 * What a pitch built by a community may be (D10-20-02): twenty to fifty long, twelve to thirty wide and goals three to
 * ten wide, at least four narrower than the pitch, so that ten players line up at kick-off and the posts stand on it.
 * The pitch every server has is thirty by eighteen with goals five wide.
 */
export const PITCH_LIMITS = Object.freeze({ name: 40, length: [20, 50], width: [12, 30], goal: [3, 10], beside: 4 });
const named = (v, most) => typeof v === 'string' && v.trim().length > 0 && v.length <= most && !/[\u0000-\u001f\u007f]/.test(v);
/** The first measure out of bounds, or null: `length`, `width` or `goal` (too wide for the pitch counts as one). */
export function pitchProblem(length, width, goal) {
    const L = PITCH_LIMITS;
    if (!finiteIn(length, L.length[0], L.length[1]))
        return 'length';
    if (!finiteIn(width, L.width[0], L.width[1]))
        return 'width';
    if (!finiteIn(goal, L.goal[0], L.goal[1]) || goal > width - L.beside)
        return 'goal';
    return null;
}
/** What a host may choose, `{ name, pitch: [length, width, goal] }`, read strictly: anything else is no pitch at all. */
export function parseFootballPitch(raw) {
    if (!exactKeys(raw, ['name', 'pitch']) || !named(raw.name, PITCH_LIMITS.name))
        return null;
    if (!Array.isArray(raw.pitch) || raw.pitch.length !== 3 || !raw.pitch.every(v => typeof v === 'number'))
        return null;
    const [length, width, goal] = raw.pitch;
    if (pitchProblem(length, width, goal) !== null)
        return null;
    const name = raw.name.trim();
    const pitch = [length, width, goal];
    return { name, pitch, toJSON: () => ({ name, pitch: [...pitch] }) };
}
/** The measures the rules run on, from a pitch's length, width and goal. */
export function pitchOf([length, width, goal]) {
    return { hw: length / 2, hd: width / 2, goalHalf: goal / 2, goalDepth: PITCH.goalDepth };
}
function kickoff(s) {
    s.ball = { pos: { x: 0, z: 0 }, vel: { x: 0, z: 0 } };
    const perTeam = [0, 0];
    for (const p of s.players) {
        const i = perTeam[p.team]++;
        p.pos = { x: (p.team === 0 ? -1 : 1) * (4 + Math.floor(i / 3) * 4), z: ((i % 3) - 1) * 4 };
        p.vel = { x: 0, z: 0 };
        p.facing = p.team === 0 ? 0 : Math.PI;
    }
    s.pause = KICKOFF_PAUSE;
}
export function stepFootball(s, dt) {
    const PITCH = s.pitch;
    if (s.pause > 0) {
        s.pause -= dt;
        return;
    }
    s.clock += dt;
    for (const p of s.players) {
        p.cooldown = Math.max(0, p.cooldown - dt);
        steer(p.vel, { x: p.input.x, z: p.input.z }, RUN, ACCEL, dt);
        if (Math.hypot(p.input.x, p.input.z) > 0.1)
            p.facing = atan2(p.input.z, p.input.x);
        p.pos.x += p.vel.x * dt;
        p.pos.z += p.vel.z * dt;
        containCircle(p.pos, p.vel, PLAYER_R, -PITCH.hw - 1, -PITCH.hd, PITCH.hw + 1, PITCH.hd, 0);
        if (p.input.action && p.cooldown === 0 && dist(p.pos, s.ball.pos) <= KICK_REACH) {
            const stick = { x: p.input.x, z: p.input.z };
            const dir = len(stick) > 0.2 ? norm(stick) : norm(sub(s.ball.pos, p.pos));
            s.ball.vel = { x: dir.x * KICK_SPEED, z: dir.z * KICK_SPEED };
            p.cooldown = KICK_COOLDOWN;
            s.lastTouch = p.id;
        }
    }
    for (let i = 0; i < s.players.length; i++) {
        for (let j = i + 1; j < s.players.length; j++)
            collideCircles(at(s.players, i).pos, at(s.players, i).vel, at(s.players, j).pos, at(s.players, j).vel, PLAYER_R, PLAYER_R, 0.2);
        if (collideCircles(at(s.players, i).pos, at(s.players, i).vel, s.ball.pos, s.ball.vel, PLAYER_R, BALL_R, 0.5, 6, 1))
            s.lastTouch = at(s.players, i).id;
    }
    const b = s.ball;
    const sp = len(b.vel);
    if (sp > 0) {
        const ns = Math.max(0, sp - BALL_FRICTION * dt);
        b.vel.x *= ns / sp;
        b.vel.z *= ns / sp;
    }
    b.pos.x += b.vel.x * dt;
    b.pos.z += b.vel.z * dt;
    const inMouth = Math.abs(b.pos.z) < PITCH.goalHalf - BALL_R;
    if (Math.abs(b.pos.x) > PITCH.hw + BALL_R && inMouth) {
        const scoringTeam = b.pos.x > 0 ? 0 : 1;
        s.score[scoringTeam]++;
        const scorer = s.players.find(p => p.id === s.lastTouch);
        if (scorer && scorer.team === scoringTeam)
            scorer.goals++;
        s.event = `GOAL for ${scoringTeam === 0 ? 'Blue' : 'Orange'}${scorer ? ` (${scorer.id})` : ''}`;
        kickoff(s);
        return;
    }
    // The goal mouth is open; everywhere else the touchlines and byelines rebound the ball.
    if (inMouth)
        containCircle(b.pos, b.vel, BALL_R, -PITCH.hw - PITCH.goalDepth, -PITCH.hd, PITCH.hw + PITCH.goalDepth, PITCH.hd, 0.4);
    else
        containCircle(b.pos, b.vel, BALL_R, -PITCH.hw, -PITCH.hd, PITCH.hw, PITCH.hd, 0.7);
}
export const footballGame = {
    id: 'mini-football', title: 'Mini Football', minPlayers: 2, maxPlayers: 10, realtime: true, maxInputsPerSecond: 30,
    create(players, rng, setup) {
        const built = setup?.course ?? null;
        const ps = rng.shuffle([...players]).map((id, i) => ({ id, team: (i % 2), pos: { x: 0, z: 0 }, vel: { x: 0, z: 0 },
            input: { kind: 'stick', x: 0, z: 0, jump: false, action: false }, facing: 0, cooldown: 0, goals: 0 }));
        const s = { players: ps, ball: { pos: { x: 0, z: 0 }, vel: { x: 0, z: 0 } }, score: [0, 0], clock: 0, pause: 0, lastTouch: null, event: 'kick-off', done: false,
            pitch: built ? pitchOf(built.pitch) : PITCH, pitchName: built ? built.name : null, measures: built ? built.pitch : null };
        kickoff(s);
        return s;
    },
    /** `{ course }`, a pitch already read by `parseFootballPitch`, or nothing for the pitch every server has. */
    parseSetup(raw) {
        if (!exactKeys(raw, ['course']))
            return null;
        const course = parseFootballPitch(raw.course);
        return course ? { course } : null;
    },
    parseInput: parseStick,
    apply(s, player, input) { const p = s.players.find(x => x.id === player); if (!p)
        throw new Error('not_in_round'); p.input = input; },
    tick(s, dt) { if (s.done)
        return; stepFootball(s, dt); if (s.clock >= MATCH_SECONDS)
        s.done = true; },
    remove(s, player) {
        s.players = s.players.filter(p => p.id !== player);
        // End early if a whole team has left.
        if (!s.players.some(p => p.team === 0) || !s.players.some(p => p.team === 1))
            s.done = true;
    },
    result(s) {
        const scores = Object.fromEntries(s.players.map(p => [p.id, s.score[p.team] * 10 + p.goals]));
        if (!s.done)
            return { finished: false, winners: [], scores };
        const teamLeft = [s.players.some(p => p.team === 0), s.players.some(p => p.team === 1)];
        let win = s.score[0] > s.score[1] ? 0 : s.score[1] > s.score[0] ? 1 : null;
        if (!teamLeft[0] && teamLeft[1])
            win = 1;
        else if (!teamLeft[1] && teamLeft[0])
            win = 0;
        return { finished: true, winners: win === null ? [] : s.players.filter(p => p.team === win).map(p => p.id), scores, reason: win === null ? 'draw' : 'goals' };
    },
    view(s, viewer) {
        const view = { viewer, score: [...s.score], clock: round4(s.clock), limit: MATCH_SECONDS, event: s.event, pause: round4(Math.max(0, s.pause)),
            ball: { x: round4(s.ball.pos.x), z: round4(s.ball.pos.z) },
            players: s.players.map(p => ({ id: p.id, team: p.team, x: round4(p.pos.x), z: round4(p.pos.z), f: round4(p.facing), goals: p.goals })) };
        if (s.pitchName !== null && s.measures !== null)
            view.course = { name: s.pitchName, pitch: [...s.measures] };
        return view;
    },
};
export function footballScene(v) {
    const built = v.course ? parseFootballPitch(v.course) : null;
    const PITCH = built ? pitchOf(built.pitch) : PITCH_USUAL;
    const prims = [box(0, -0.1, 0, PITCH.hw * 2 + 4, 0.2, PITCH.hd * 2 + 4, [0.2, 0.55, 0.25]),
        box(0, 0.01, 0, 0.15, 0.02, PITCH.hd * 2, [0.95, 0.95, 0.95])];
    for (const side of [-1, 1]) {
        prims.push(box(side * (PITCH.hw + PITCH.goalDepth / 2), 1, -PITCH.goalHalf, PITCH.goalDepth, 2, 0.15, [0.95, 0.95, 0.95]), box(side * (PITCH.hw + PITCH.goalDepth / 2), 1, PITCH.goalHalf, PITCH.goalDepth, 2, 0.15, [0.95, 0.95, 0.95]), box(side * (PITCH.hw + PITCH.goalDepth), 1, 0, 0.15, 2, PITCH.goalHalf * 2, [0.85, 0.85, 0.85]));
    }
    prims.push(ball(v.ball.x, BALL_R, v.ball.z, BALL_R * 2, [0.97, 0.97, 0.97]));
    let focus = { x: v.ball.x, y: 0, z: v.ball.z };
    for (const p of v.players) {
        prims.push(...avatar(p.x, 0, p.z, p.f, p.team === 0 ? [0.25, 0.5, 0.95] : [0.98, 0.55, 0.15]));
        if (p.id === v.viewer)
            focus = { x: (p.x + v.ball.x) / 2, y: 0, z: (p.z + v.ball.z) / 2 };
    }
    const me = v.players.find(p => p.id === v.viewer);
    const left = Math.max(0, v.limit - v.clock);
    return { prims, focus, zoom: 20,
        hud: [`Blue ${at(v.score, 0)} – ${at(v.score, 1)} Orange · ${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')}`, me ? `You play for ${me.team === 0 ? 'Blue' : 'Orange'} · goals ${me.goals}` : 'Spectating', v.pause > 0 ? `${v.event} — restart in ${v.pause.toFixed(1)} s` : v.event] };
}
