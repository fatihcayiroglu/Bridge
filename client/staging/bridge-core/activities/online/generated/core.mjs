const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SHOT = 8;
const MAX_STROKES = 12;
const SUBSTEPS_PER_UNIT = 24;
const ROUND_DIGITS = 10_000;
function validPoint(p) {
    return p !== null && typeof p === 'object'
        && Number.isFinite(p.x) && Number.isFinite(p.y);
}
function inside(point, course) {
    return point.x >= 0 && point.x <= course.width
        && point.y >= 0 && point.y <= course.height;
}
function insideObstacle(point, obstacle) {
    return point.x >= obstacle.x && point.x <= obstacle.x + obstacle.width
        && point.y >= obstacle.y && point.y <= obstacle.y + obstacle.height;
}
function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
}
function rounded(value) {
    return Math.round(value * ROUND_DIGITS) / ROUND_DIGITS;
}
function copyPoint(p) { return { x: p.x, y: p.y }; }
export function validateGolfCourse(course) {
    if (!course || typeof course.id !== 'string' || !ID.test(course.id) || !Number.isFinite(course.width)
        || !Number.isFinite(course.height) || course.width < 10 || course.width > 100
        || course.height < 6 || course.height > 100 || !validPoint(course.tee)
        || !validPoint(course.cup) || !inside(course.tee, course)
        || !inside(course.cup, course) || !Number.isFinite(course.cupRadius)
        || course.cupRadius < 0.2 || course.cupRadius > 1.5
        || !Array.isArray(course.obstacles) || course.obstacles.length > 64
        || distance(course.tee, course.cup) <= course.cupRadius) {
        throw new TypeError('invalid_course');
    }
    for (const obstacle of course.obstacles) {
        if (!obstacle || !Number.isFinite(obstacle.x) || !Number.isFinite(obstacle.y)
            || !Number.isFinite(obstacle.width) || !Number.isFinite(obstacle.height)
            || obstacle.width <= 0 || obstacle.height <= 0
            || !inside({ x: obstacle.x, y: obstacle.y }, course)
            || !inside({ x: obstacle.x + obstacle.width, y: obstacle.y + obstacle.height }, course)
            || insideObstacle(course.tee, obstacle) || insideObstacle(course.cup, obstacle)) {
            throw new TypeError('invalid_obstacle');
        }
    }
}
/** One hole, turn-based; a physics/render adapter can be added without trusting the client. */
export class MiniGolfRound {
    sessionId;
    course;
    players;
    versionNumber = 0;
    currentIndex = 0;
    constructor(sessionId, course, authenticatedPlayerIds) {
        validateGolfCourse(course);
        if (typeof sessionId !== 'string' || !ID.test(sessionId) || !Array.isArray(authenticatedPlayerIds)
            || authenticatedPlayerIds.length < 2 || authenticatedPlayerIds.length > 8
            || new Set(authenticatedPlayerIds).size !== authenticatedPlayerIds.length
            || authenticatedPlayerIds.some(id => typeof id !== 'string' || !ID.test(id))) {
            throw new TypeError('invalid_session_or_players');
        }
        // Immutable owned copy: the caller cannot mutate the course after validation.
        this.course = Object.freeze({ ...course, tee: { ...course.tee }, cup: { ...course.cup },
            obstacles: Object.freeze(course.obstacles.map(obstacle => Object.freeze({ ...obstacle }))) });
        this.sessionId = sessionId;
        this.players = authenticatedPlayerIds.map(id => ({ id, ball: copyPoint(course.tee),
            strokes: 0, holed: false, finished: false }));
    }
    get snapshot() {
        const current = this.players[this.currentIndex];
        return {
            sessionId: this.sessionId, version: this.versionNumber,
            currentPlayerId: current && !this.players.every(p => p.finished) ? current.id : null,
            finished: this.players.every(p => p.finished),
            players: this.players.map(p => ({ ...p, ball: copyPoint(p.ball) })),
        };
    }
    /** Rejects stale/replayed commands, wrong actor and unbounded/NaN vectors. */
    shoot(actorId, expectedVersion, vector) {
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion !== this.versionNumber) {
            throw new Error('stale_version');
        }
        const current = this.players[this.currentIndex];
        if (!current || this.players.every(p => p.finished))
            throw new Error('round_finished');
        if (current.id !== actorId)
            throw new Error('wrong_turn');
        if (!validPoint(vector) || Math.hypot(vector.x, vector.y) < 0.2
            || Math.hypot(vector.x, vector.y) > MAX_SHOT)
            throw new TypeError('invalid_shot');
        const length = Math.hypot(vector.x, vector.y);
        const steps = Math.ceil(length * SUBSTEPS_PER_UNIT);
        const dx = vector.x / steps;
        const dy = vector.y / steps;
        let ball = copyPoint(current.ball);
        let holed = false;
        // Substeps prevent tunnelling through narrow obstacles and cups.
        for (let step = 0; step < steps; step++) {
            const candidate = { x: ball.x + dx, y: ball.y + dy };
            if (!inside(candidate, this.course) || this.course.obstacles.some(o => insideObstacle(candidate, o)))
                break;
            ball = candidate;
            if (distance(ball, this.course.cup) <= this.course.cupRadius) {
                ball = copyPoint(this.course.cup);
                holed = true;
                break;
            }
        }
        const strokes = current.strokes + 1;
        this.players[this.currentIndex] = {
            id: current.id, ball: { x: rounded(ball.x), y: rounded(ball.y) },
            strokes, holed, finished: holed || strokes >= MAX_STROKES,
        };
        this.versionNumber++;
        if (!this.players.every(p => p.finished)) {
            for (let offset = 1; offset <= this.players.length; offset++) {
                const nextIndex = (this.currentIndex + offset) % this.players.length;
                if (!this.players[nextIndex].finished) {
                    this.currentIndex = nextIndex;
                    break;
                }
            }
        }
        return this.snapshot;
    }
}
/** Simple, reviewable course for deterministic tests and eventual 3D renderer. */
export const STARTER_COURSE = Object.freeze({
    id: 'starter-hole-1', width: 20, height: 10,
    tee: Object.freeze({ x: 1, y: 5 }), cup: Object.freeze({ x: 18, y: 5 }),
    cupRadius: 0.45,
    obstacles: Object.freeze([Object.freeze({ x: 8, y: 3, width: 1, height: 4 })]),
});
