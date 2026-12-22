/**
 * Bridge Activities v2 / 3D Social Room authority core (NOT live in product).
 * Coordinates represent an avatar's floor plane; the 3D renderer is separate.
 * Only the authenticated server may call join/move/leave on behalf of a peer.
 * No microphone/audio, credentials, location or IP data are stored here.
 */
import { WORLD_BOUNDS, WORLD_DISTRICTS, WORLD_PORTALS, isWalkableWorldSegment, nearbyWorldPortal, isWorldPosition, worldDistrictAt } from './world-map.ts';

export interface RoomPosition { readonly x: number; readonly z: number }
export interface RoomAvatar {
  readonly userId: string;
  readonly position: RoomPosition;
  readonly sequence: number;
  readonly districtId?: string;
}
export interface SocialRoomSnapshot {
  readonly roomId: string;
  readonly revision: number;
  readonly avatars: readonly RoomAvatar[];
  readonly occupantCount?: number;
  readonly world?: { readonly bounds: typeof WORLD_BOUNDS; readonly districts: typeof WORLD_DISTRICTS; readonly portals: typeof WORLD_PORTALS };
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_OCCUPANTS = 16;
const MAX_SPEED_UNITS_PER_SEC = 4;
const MAX_SINGLE_MOVE = 1.0;
const MIN_EVENT_INTERVAL_MS = 50;
const ROOM_LIMIT = 16;
const SPAWNS: readonly RoomPosition[] = Object.freeze([
  { x: -8, z: -8 }, { x: -4, z: -8 }, { x: 0, z: -8 }, { x: 4, z: -8 },
  { x: 8, z: -8 }, { x: -8, z: -4 }, { x: -4, z: -4 }, { x: 0, z: -4 },
  { x: 4, z: -4 }, { x: 8, z: -4 }, { x: -8, z: 0 }, { x: -4, z: 0 },
  { x: 0, z: 0 }, { x: 4, z: 0 }, { x: 8, z: 0 }, { x: -8, z: 4 },
]);

interface StoredAvatar {
  userId: string;
  position: RoomPosition;
  sequence: number;
  lastMovementAt: number;
  lastActivityAt: number;
}

export class SocialRoom {
  private readonly roomId: string;
  private readonly nowMs: () => number;
  private readonly expandedWorld: boolean;
  private readonly occupants = new Map<string, StoredAvatar>();
  private revisionNumber = 0;
  private closed = false;

  constructor(roomId: string, serverNowMs: () => number, options: { expandedWorld?: boolean } = {}) {
    if (typeof roomId !== 'string' || !ID.test(roomId) || typeof serverNowMs !== 'function') throw new TypeError('invalid_room');
    this.roomId = roomId;
    this.nowMs = serverNowMs;
    if (typeof options !== 'object' || options === null ||
        (options.expandedWorld !== undefined && typeof options.expandedWorld !== 'boolean')) throw new TypeError('invalid_options');
    this.expandedWorld = options.expandedWorld === true;
  }

  get snapshot(): SocialRoomSnapshot {
    return this.makeSnapshot();
  }

  /** Limit remote avatar data to a nearby radius; always include the viewer. */
  snapshotFor(authenticatedUserId: string): SocialRoomSnapshot {
    if (!this.expandedWorld) return this.makeSnapshot();
    const viewer = this.occupants.get(authenticatedUserId);
    if (!viewer) throw new Error('not_a_member');
    return this.makeSnapshot(viewer.position);
  }

  private makeSnapshot(centre?: RoomPosition): SocialRoomSnapshot {
    const avatars = [...this.occupants.values()]
      .filter(a => !centre || Math.hypot(a.position.x - centre.x, a.position.z - centre.z) <= 28)
      .map(a => ({userId: a.userId, position: {...a.position}, sequence: a.sequence,
        ...(this.expandedWorld ? {districtId: worldDistrictAt(a.position)?.id} : {})}));
    return {roomId: this.roomId, revision: this.revisionNumber, avatars,
      ...(this.expandedWorld ? {occupantCount: this.occupants.size,
        world: {bounds: {...WORLD_BOUNDS}, districts: WORLD_DISTRICTS.map(d =>
          ({...d, bounds: {...d.bounds}})), portals: WORLD_PORTALS.map(p=>({...p, position:{...p.position}}))}} : {})};
  }

  join(authenticatedUserId: string): SocialRoomSnapshot {
    if (this.closed) throw new Error('room_closed');
    if (typeof authenticatedUserId !== 'string' || !ID.test(authenticatedUserId)) throw new TypeError('invalid_identity');
    if (this.occupants.has(authenticatedUserId)) return this.snapshot;
    if (this.occupants.size >= MAX_OCCUPANTS) throw new Error('room_full');
    const now = this.nowMs();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid_clock');
    const occupied = new Set([...this.occupants.values()].map(a => `${a.position.x}:${a.position.z}`));
    const spawn = SPAWNS.find(p => !occupied.has(`${p.x}:${p.z}`));
    if (!spawn) throw new Error('no_safe_spawn');
    this.occupants.set(authenticatedUserId, { userId: authenticatedUserId,
      position: { ...spawn }, sequence: 0, lastMovementAt: now, lastActivityAt: now });
    this.revisionNumber++;
    return this.snapshot;
  }

  move(authenticatedUserId: string, sequence: number, position: RoomPosition): SocialRoomSnapshot {
    if (this.closed) throw new Error('room_closed');
    const avatar = this.occupants.get(authenticatedUserId);
    if (!avatar) throw new Error('not_a_member');
    if (!Number.isSafeInteger(sequence) || sequence <= avatar.sequence) throw new Error('replayed_move');
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.z)
        || (this.expandedWorld ? !isWorldPosition(position) :
          (Math.abs(position.x) > ROOM_LIMIT || Math.abs(position.z) > ROOM_LIMIT))) {
      throw new TypeError('invalid_position');
    }
    const now = this.nowMs();
    if (!Number.isSafeInteger(now) || now < avatar.lastMovementAt) throw new Error('invalid_clock');
    const elapsedMs = now - avatar.lastMovementAt;
    if (elapsedMs < MIN_EVENT_INTERVAL_MS) throw new Error('rate_limited');
    const displacement = Math.hypot(position.x - avatar.position.x, position.z - avatar.position.z);
    if (displacement > MAX_SINGLE_MOVE + 1e-9 ||
        displacement > MAX_SPEED_UNITS_PER_SEC * elapsedMs / 1000 + 1e-9) {
      throw new Error('movement_too_fast');
    }
    if (this.expandedWorld && !isWalkableWorldSegment(avatar.position, position)) {
      throw new Error('blocked_by_obstacle');
    }
    avatar.position = { x: position.x, z: position.z };
    avatar.sequence = sequence;
    avatar.lastMovementAt = now;
    avatar.lastActivityAt = now;
    this.revisionNumber++;
    return this.snapshot;
  }

  /** Renew a bounded session lease without changing the avatar's position or move rate limit. */
  heartbeat(authenticatedUserId: string): void {
    if (this.closed) throw new Error('room_closed');
    const avatar = this.occupants.get(authenticatedUserId);
    if (!avatar) throw new Error('not_a_member');
    const now = this.nowMs();
    if (!Number.isSafeInteger(now) || now < avatar.lastActivityAt) throw new Error('invalid_clock');
    avatar.lastActivityAt = now;
    // This is not a visible movement: no revision or movement sequence changes.
  }

  /** Server-owned expiration. Snapshots and client-supplied timestamps cannot renew leases. */
  expireInactive(maxIdleMs: number): readonly string[] {
    if (!Number.isSafeInteger(maxIdleMs) || maxIdleMs < 1000) throw new TypeError('invalid_lease');
    if (this.closed) return [];
    const now = this.nowMs();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid_clock');
    const expired: string[] = [];
    for (const avatar of this.occupants.values()) {
      if (now < avatar.lastActivityAt) throw new Error('invalid_clock');
      if (now - avatar.lastActivityAt > maxIdleMs) {
        expired.push(avatar.userId);
        this.occupants.delete(avatar.userId);
        this.revisionNumber++;
      }
    }
    return expired;
  }

  /** Verify portal proximity using server-stored position, not client claims. */
  activatePortal(authenticatedUserId: string, portalId: string): { gameId: string; launchPath: string } {
    if (this.closed) throw new Error('room_closed');
    const avatar=this.occupants.get(authenticatedUserId);
    if (!avatar) throw new Error('not_a_member');
    if (!this.expandedWorld || typeof portalId !== 'string' || !WORLD_PORTALS.some(p=>p.id===portalId)) {
      throw new Error('unknown_portal');
    }
    const portal=nearbyWorldPortal(avatar.position,portalId);
    if (!portal) throw new Error('portal_too_far');
    if (portal.stage !== 'lab') throw new Error('portal_unavailable');
    // Mini Golf keeps its original two-player lab; the arcade hosts every game.
    return {gameId:portal.gameId,launchPath:portal.gameId === 'mini-golf' ? '/' : `/arcade/#game=${portal.gameId}`};
  }

  leave(authenticatedUserId: string): SocialRoomSnapshot {
    if (this.occupants.delete(authenticatedUserId)) this.revisionNumber++;
    return this.snapshot;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.occupants.clear();
    this.revisionNumber++;
  }
}
