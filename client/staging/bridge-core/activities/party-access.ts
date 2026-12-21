/** Isolated P8 local-party admission authority. Not production identity or channel ACLs.
 * The host is fixed to a demo actor; never accept actor identity from request bodies.
 * All grants are scoped to this one process-lifetime room and must be consumed on join.
 */
export type PartyActor = 'alice' | 'bob';
export type PartyState = Readonly<{
  isPrivate: boolean;
  isHost: boolean;
  pendingGuest: PartyActor | null;
  requestState: 'none' | 'pending' | 'approved';
}>;

type Pending = { guest: PartyActor; expiresAt: number };
type Approval = { guest: PartyActor; expiresAt: number };

export class PartyAccess {
  private isPrivate = false;
  private pending: Pending | null = null;
  private approval: Approval | null = null;
  private nextRequestAt = new Map<PartyActor, number>();
  private readonly requestTtlMs = 60_000;
  private readonly approvalTtlMs = 30_000;
  private readonly requestCooldownMs = 2_000;

  constructor(private readonly nowMs: () => number) {
    if (typeof nowMs !== 'function') throw new TypeError('invalid_clock');
  }
  private now(): number {
    const time = this.nowMs();
    if (!Number.isSafeInteger(time) || time < 0) throw new Error('invalid_clock');
    return time;
  }
  private prune(time: number): void {
    if (this.pending && time >= this.pending.expiresAt) this.pending = null;
    if (this.approval && time >= this.approval.expiresAt) this.approval = null;
  }
  state(actor: PartyActor): PartyState {
    const now = this.now();this.prune(now);
    return {
      isPrivate: this.isPrivate,
      isHost: actor === 'alice',
      pendingGuest: actor === 'alice' ? (this.pending?.guest ?? null) : null,
      requestState: actor === 'bob'
        ? this.pending?.guest === actor ? 'pending' : this.approval?.guest === actor ? 'approved' : 'none'
        : 'none',
    };
  }
  /** The HTTP caller must independently prove a live host membership. */
  setPrivate(host: PartyActor, enabled: boolean): void {
    if (host !== 'alice') throw new Error('host_only');
    if (typeof enabled !== 'boolean') throw new Error('invalid_payload');
    this.now();
    this.isPrivate = enabled;
    this.pending = null;
    this.approval = null;
    this.nextRequestAt.clear();
  }
  request(guest: PartyActor): void {
    if (guest === 'alice') throw new Error('invalid_guest');
    const now = this.now();this.prune(now);
    if (!this.isPrivate) throw new Error('room_not_private');
    if (this.approval?.guest === guest) throw new Error('already_approved');
    if (this.pending?.guest === guest) throw new Error('already_pending');
    if (now < (this.nextRequestAt.get(guest) ?? -1)) throw new Error('rate_limited');
    this.pending = {guest,expiresAt: now + this.requestTtlMs};
    this.nextRequestAt.set(guest,now + this.requestCooldownMs);
  }
  approve(host: PartyActor, guest: PartyActor): void {
    if (host !== 'alice') throw new Error('host_only');
    const now = this.now();this.prune(now);
    if (!this.isPrivate || this.pending?.guest !== guest) throw new Error('no_pending_request');
    this.pending = null;
    this.approval = {guest,expiresAt:now + this.approvalTtlMs};
  }
  deny(host: PartyActor, guest: PartyActor): void {
    if (host !== 'alice') throw new Error('host_only');
    const now=this.now();this.prune(now);
    if (!this.isPrivate || this.pending?.guest !== guest) throw new Error('no_pending_request');
    this.pending = null;
  }
  /** Must check before SocialRoom.join and consume only after join succeeds. */
  canJoin(actor: PartyActor): boolean {
    const now=this.now();this.prune(now);
    return actor === 'alice' || !this.isPrivate || this.approval?.guest === actor;
  }
  consumeJoin(actor: PartyActor): void {
    const now=this.now();this.prune(now);
    if (actor === 'alice' || !this.isPrivate) return;
    if (this.approval?.guest !== actor) throw new Error('invite_required');
    this.approval = null;
  }
  /** A kicked guest cannot reenter a private room without new approval. */
  revoke(host: PartyActor, guest: PartyActor): void {
    if (host !== 'alice') throw new Error('host_only');
    this.now();
    if (guest === 'alice') throw new Error('invalid_guest');
    if (!this.isPrivate) throw new Error('room_not_private');
    if (this.pending?.guest === guest) this.pending = null;
    if (this.approval?.guest === guest) this.approval = null;
  }
}
