// client/staging/bridge-core/gaming/proximity-audio.ts
//
// X-P8-D / P8-06 — proximity, positional and radio voice: the pure maths.
//
// STATUS: IMPLEMENTED_UNVERIFIED, dormant. Nothing in the production client imports this;
// it is the tested core a future game SDK / voice channel will call. It performs no
// audio I/O and no networking.
//
// Privacy rules built in (the position is personal data in a game):
//   · positions arrive from a game process and are UNTRUSTED: non-finite, out-of-world
//     or oversized values are rejected, never clamped into plausibility;
//   · `quantizePosition` snaps a position to a grid before it is shared, so peers learn
//     "roughly where", not a precise track;
//   · `audiblePeers` returns only peers inside the hearing radius, capped at `maxPeers`,
//     so a client never mixes (or learns the existence of) an unbounded crowd.

export interface Vec3 { x: number; y: number; z: number }

export type DistanceModel = 'linear' | 'inverse' | 'exponential';

export interface FalloffOptions {
  /** Distance inside which a source is at full volume. */
  refDistance: number;
  /** Distance beyond which a source is silent. */
  maxDistance: number;
  model: DistanceModel;
  /** Roll-off factor; 1 is the Web Audio default. */
  rolloff: number;
}

export const DEFAULT_FALLOFF: FalloffOptions = { refDistance: 2, maxDistance: 40, model: 'inverse', rolloff: 1 };

/** Largest absolute coordinate accepted. Bigger worlds must be re-based by the game. */
export const WORLD_LIMIT = 1_000_000;

export type PositionCheck = { ok: true; value: Vec3 } | { ok: false; reason: 'not_object' | 'not_finite' | 'out_of_world' };

export function checkPosition(raw: unknown): PositionCheck {
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'not_object' };
  const r = raw as Record<string, unknown>;
  const { x, y, z } = r;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return { ok: false, reason: 'not_finite' };
  if (Math.abs(x) > WORLD_LIMIT || Math.abs(y) > WORLD_LIMIT || Math.abs(z) > WORLD_LIMIT) return { ok: false, reason: 'out_of_world' };
  return { ok: true, value: { x, y, z } };
}

export function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** Validates falloff settings; throws on nonsense so a misconfigured game fails loudly. */
export function assertFalloff(o: FalloffOptions): void {
  if (!(o.refDistance > 0) || !Number.isFinite(o.refDistance)) throw new RangeError('refDistance must be > 0');
  if (!(o.maxDistance > o.refDistance) || !Number.isFinite(o.maxDistance)) throw new RangeError('maxDistance must exceed refDistance');
  if (!(o.rolloff >= 0) || !Number.isFinite(o.rolloff)) throw new RangeError('rolloff must be >= 0');
  if (o.model !== 'linear' && o.model !== 'inverse' && o.model !== 'exponential') throw new RangeError('unknown distance model');
}

/** Linear gain 0..1 for a source at `dist`, following the Web Audio PannerNode models. */
export function gainForDistance(dist: number, options: FalloffOptions = DEFAULT_FALLOFF): number {
  assertFalloff(options);
  if (!Number.isFinite(dist) || dist < 0) return 0;
  const { refDistance: ref, maxDistance: max, rolloff, model } = options;
  if (dist >= max) return 0;
  const d = Math.max(dist, ref);
  let gain: number;
  if (model === 'linear') gain = 1 - rolloff * ((d - ref) / (max - ref));
  else if (model === 'inverse') gain = ref / (ref + rolloff * (d - ref));
  else gain = Math.pow(d / ref, -rolloff);
  return Math.max(0, Math.min(1, gain));
}

/**
 * Stereo pan -1 (left) .. 1 (right) of `source` as heard by a listener at `listener`
 * facing `yaw` radians (0 = +z, increasing toward +x). Sources directly ahead or behind
 * pan to 0; a source exactly at the listener's position pans to 0.
 */
export function stereoPan(listener: Vec3, yaw: number, source: Vec3): number {
  if (!Number.isFinite(yaw)) return 0;
  const dx = source.x - listener.x;
  const dz = source.z - listener.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-9) return 0;
  // Listener's right-hand unit vector for a facing of `yaw`.
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);
  const pan = (dx * rx + dz * rz) / len;
  return Math.max(-1, Math.min(1, Math.abs(pan) < 1e-12 ? 0 : pan));
}

export interface PeerPosition { id: string; position: Vec3 }
export interface AudiblePeer { id: string; distance: number; gain: number; pan: number }

/**
 * The peers a listener should hear: inside `maxDistance`, loudest first (nearest),
 * capped at `maxPeers`. Ties break on id so the result is deterministic.
 * Peers with an invalid position are skipped, never guessed at.
 */
export function audiblePeers(
  listener: Vec3, yaw: number, peers: readonly PeerPosition[],
  options: FalloffOptions = DEFAULT_FALLOFF, maxPeers = 16,
): AudiblePeer[] {
  assertFalloff(options);
  const cap = Math.max(0, Math.min(Math.floor(maxPeers), 256));
  const out: AudiblePeer[] = [];
  for (const peer of peers) {
    if (!checkPosition(peer.position).ok) continue;
    const d = distance(listener, peer.position);
    const gain = gainForDistance(d, options);
    if (gain <= 0) continue;
    out.push({ id: peer.id, distance: d, gain, pan: stereoPan(listener, yaw, peer.position) });
  }
  out.sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out.slice(0, cap);
}

/** Snaps a position to a `grid`-sized lattice before it is shared with other players. */
export function quantizePosition(p: Vec3, grid: number): Vec3 {
  if (!(grid > 0) || !Number.isFinite(grid)) throw new RangeError('grid must be > 0');
  const q = (v: number): number => {
    const r = Math.round(v / grid) * grid;
    return Object.is(r, -0) ? 0 : r;
  };
  return { x: q(p.x), y: q(p.y), z: q(p.z) };
}

export interface RadioProfile {
  /** Band-pass corners in Hz. */
  lowCutHz: number;
  highCutHz: number;
  /** 0..1 soft-clip drive for the "radio" character. */
  drive: number;
  /** Fixed output gain; radio ignores distance by design. */
  gain: number;
}

export const RADIO_PROFILE: RadioProfile = { lowCutHz: 300, highCutHz: 3400, drive: 0.35, gain: 0.9 };

/** Soft-clip transfer for the radio effect; monotonic, output within [-1, 1]. */
export function radioShape(sample: number, drive: number): number {
  const s = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
  const k = Math.max(0, Math.min(1, drive)) * 20;
  return k === 0 ? s : Math.tanh(k * s) / Math.tanh(k);
}

/** Radio channels reach everyone in the same radio group regardless of distance. */
export function radioPeers(selfId: string, group: ReadonlyMap<string, string>, selfGroup: string, maxPeers = 32): string[] {
  const ids: string[] = [];
  for (const [id, g] of group) if (id !== selfId && g === selfGroup) ids.push(id);
  return ids.sort().slice(0, Math.max(0, Math.min(Math.floor(maxPeers), 256)));
}
