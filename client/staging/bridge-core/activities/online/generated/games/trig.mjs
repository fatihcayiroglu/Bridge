/**
 * `Math.sin`, `Math.cos` and `Math.atan2` with the same last bit on every computer. V8 leaves them to compiled
 * code, and on 64-bit ARM (Apple computers, phones, some servers) that code rounds a few in a thousand differently than on
 * x86-64: enough for a cue ball to end up elsewhere. This is fdlibm 5.3, as in rust/bridge-game-core/src/kit.rs
 * (`js_sin`, `js_cos`, `js_atan2`), in plain arithmetic, which JavaScript defines exactly. Checked against
 * rust/bridge-game-core/vectors/trig.json.
 */
const bits = new DataView(new ArrayBuffer(8));
const highWord = (x) => { bits.setFloat64(0, x); return bits.getUint32(0); };
const fromHighWord = (word) => { bits.setUint32(0, word); bits.setUint32(4, 0); return bits.getFloat64(0); };
function kernelSin(x, y, hasTail) {
    if ((highWord(x) & 0x7fffffff) < 0x3e400000)
        return x; // |x| < 2^-27
    const z = x * x;
    const v = z * x;
    const r = 0.00833333333332249 + z * (-0.0001984126982985795 + z * (2.7557313707070068e-6
        + z * (-2.5050760253406863e-8 + z * 1.58969099521155e-10)));
    const s1 = -0.16666666666666632;
    return hasTail ? x - ((z * (0.5 * y - v * r) - y) - v * s1) : x + v * (s1 + z * r);
}
function kernelCos(x, y) {
    const ix = highWord(x) & 0x7fffffff;
    if (ix < 0x3e400000)
        return 1; // |x| < 2^-27
    const z = x * x;
    const r = z * (0.0416666666666666 + z * (-0.001388888888887411 + z * (2.480158728947673e-5
        + z * (-2.7557314351390663e-7 + z * (2.087572321298175e-9 + z * -1.1359647557788195e-11)))));
    if (ix < 0x3fd33333)
        return 1 - (0.5 * z - (z * r - x * y)); // |x| < 0.3
    const qx = ix > 0x3fe90000 ? 0.28125 : fromHighWord(ix - 0x00200000); // x/4, high word only
    const hz = 0.5 * z - qx;
    const a = 1 - qx;
    return a - (hz - (z * r - x * y));
}
/** Reduces x to y0 + y1 in [-π/4, π/4] and gives the quadrant; for |x| ≤ 2^19·π/2. */
function reduce(x) {
    const ix = highWord(x) & 0x7fffffff;
    const t = Math.abs(x);
    let n = 1;
    let r = t - 1.5707963267341256;
    let w = 6.077100506506192e-11;
    let y0;
    if (ix < 0x4002d97c) { // |x| < 3π/4
        if (ix === 0x3ff921fb) {
            r -= 6.077100506303966e-11;
            w = 2.0222662487959506e-21;
        }
        y0 = r - w;
    }
    else {
        n = Math.trunc(t * (2 / Math.PI) + 0.5);
        r = t - n * 1.5707963267341256;
        w = n * 6.077100506506192e-11;
        y0 = r - w;
        // Where most of it cancels a second and a third part of π/2 are taken away too.
        const exponent = (v) => (highWord(v) >>> 20) & 0x7ff;
        if ((ix >>> 20) - exponent(y0) > 16) {
            let before = r;
            w = n * 6.077100506303966e-11;
            r = before - w;
            w = n * 2.0222662487959506e-21 - ((before - r) - w);
            y0 = r - w;
            if ((ix >>> 20) - exponent(y0) > 49) {
                before = r;
                w = n * 2.0222662487111665e-21;
                r = before - w;
                w = n * 8.4784276603689e-32 - ((before - r) - w);
                y0 = r - w;
            }
        }
    }
    const y1 = (r - y0) - w;
    return x < 0 ? [-n, -y0, -y1] : [n, y0, y1];
}
const REACH = 0x413921fb; // 2^19·π/2, about 823 550; no game comes near it
export function sin(x) {
    const ix = highWord(x) & 0x7fffffff;
    if (ix <= 0x3fe921fb)
        return kernelSin(x, 0, false);
    if (ix > REACH)
        return Math.sin(x);
    const [n, a, b] = reduce(x);
    const v = n & 1 ? kernelCos(a, b) : kernelSin(a, b, true);
    return n & 2 ? -v : v;
}
export function cos(x) {
    const ix = highWord(x) & 0x7fffffff;
    if (ix <= 0x3fe921fb)
        return kernelCos(x, 0);
    if (ix > REACH)
        return Math.cos(x);
    const [n, a, b] = reduce(x);
    const v = n & 1 ? kernelSin(a, b, true) : kernelCos(a, b);
    return (n + 1) & 2 ? -v : v;
}
const ATAN_HI = [0.4636476090008061, Math.PI / 4, 0.982793723247329, Math.PI / 2]; // atan of 1/2, 1, 3/2, ∞
const ATAN_LO = [2.2698777452961687e-17, 3.061616997868383e-17, 1.3903311031230998e-17, 6.123233995736766e-17];
function atan(x) {
    const ix = highWord(x) & 0x7fffffff;
    if (Number.isNaN(x))
        return NaN;
    if (ix >= 0x44100000)
        return x < 0 ? -(ATAN_HI[3] + ATAN_LO[3]) : ATAN_HI[3] + ATAN_LO[3]; // |x| ≥ 2^66
    if (ix < 0x3e400000)
        return x; // |x| < 2^-27
    const a = Math.abs(x);
    let t = x;
    let part = null;
    if (ix >= 0x40038000) {
        part = 3;
        t = -1 / a;
    }
    else if (ix >= 0x3ff30000) {
        part = 2;
        t = (a - 1.5) / (1 + 1.5 * a);
    }
    else if (ix >= 0x3fe60000) {
        part = 1;
        t = (a - 1) / (a + 1);
    }
    else if (ix >= 0x3fdc0000) {
        part = 0;
        t = (2 * a - 1) / (2 + a);
    }
    const z = t * t;
    const w = z * z;
    const s1 = z * (0.3333333333333293 + w * (0.14285714272503466 + w * (0.09090887133436507
        + w * (0.06661073137387531 + w * (0.049768779946159324 + w * 0.016285820115365782)))));
    const s2 = w * (-0.19999999999876483 + w * (-0.11111110405462356 + w * (-0.0769187620504483
        + w * (-0.058335701337905735 + w * -0.036531572744216916))));
    if (part === null)
        return t - t * (s1 + s2);
    const v = ATAN_HI[part] - ((t * (s1 + s2) - ATAN_LO[part]) - t);
    return x < 0 ? -v : v;
}
export function atan2(y, x) {
    // Zeros, infinities and NaN are exact everywhere.
    if (x === 0 || y === 0 || !Number.isFinite(x) || !Number.isFinite(y))
        return Math.atan2(y, x);
    if (x === 1)
        return atan(y);
    const PI_LO = 1.2246467991473532e-16;
    const k = ((highWord(y) & 0x7fffffff) - (highWord(x) & 0x7fffffff)) >> 20;
    if (k > 60)
        return y < 0 ? -(Math.PI / 2 + 0.5 * PI_LO) : Math.PI / 2 + 0.5 * PI_LO; // |y/x| > 2^60
    const z = x < 0 && k < -60 ? 0 : atan(Math.abs(y / x));
    if (x > 0)
        return y < 0 ? -z : z;
    return y < 0 ? (z - PI_LO) - Math.PI : Math.PI - (z - PI_LO);
}
