/**
 * Bridge Controller Pass — P8 experimental, HOST-SIDE permission gate.
 *
 * STAGED ONLY: not imported by the production client. No OS input injection.
 * The signaling layer MUST authenticate the peer before calling request() or
 * authorizeInput(); the native adapter MUST re-check foreground process
 * identity immediately before injecting any input (TOCTOU protection).
 *
 * This module intentionally does not implement remote desktop, screen capture,
 * credentials/clipboard transfer, privileged input or game anti-cheat bypass.
 */

export interface GameTarget {
  /** Operating-system process identifier, not sufficient on its own. */
  processId: number;
  /** Opaque native process creation identity, prevents PID-reuse confusion. */
  processStarted: string;
  /** Canonical path determined by the trusted native host, not by the viewer. */
  executablePath: string;
}

export type GameInput =
  | { kind: 'key'; code: string; pressed: boolean }
  | { kind: 'mouse-button'; button: 'left' | 'right' | 'middle'; pressed: boolean }
  | { kind: 'mouse-move'; dx: number; dy: number };

export interface IncomingControlPacket {
  streamId: string;
  grantId: string;
  controllerId: string;
  sequence: number;
  sentAtMs: number;
  input: unknown;
}

export interface AuthenticatedViewer {
  /** Identity derived from the authenticated socket, NOT the message body. */
  peerId: string;
  streamId: string;
}

export interface HostEnvironment {
  streamLive: boolean;
  /** Snapshot obtained locally by the OS adapter, NOT the remote viewer. */
  foregroundTarget: GameTarget | null;
}

export type InputDenial =
  | 'not_active' | 'wrong_session' | 'wrong_controller' | 'replayed'
  | 'stale' | 'rate_limited' | 'invalid_input' | 'target_changed'
  | 'stream_closed' | 'paused' | 'expired';

export type InputDecision = { accepted: true; input: GameInput } | { accepted: false; reason: InputDenial };

export interface ControllerPassGrant {
  readonly id: string;
  readonly streamId: string;
  readonly hostId: string;
  readonly controllerId: string;
  readonly target: GameTarget;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface ControlRequest {
  readonly id: string;
  readonly viewerId: string;
  readonly receivedAtMs: number;
}

export interface ControllerPassOptions {
  readonly streamId: string;
  readonly hostId: string;
  /** Injection-safe random UUID/opaque ID from a trusted host implementation. */
  readonly newGrantId: () => string;
  /** Monotonic or consistently offset time from the trusted host. */
  readonly nowMs: () => number;
  /** Synchronous release of ALL remotely held buttons/keys upon teardown. */
  readonly releaseAllInput: () => void;
}

const REQUEST_TTL_MS = 30_000;
const MAX_GRANT_MS = 5 * 60_000;
const MAX_PACKET_AGE_MS = 750;
const MAX_FUTURE_MS = 200;
const MAX_PACKETS_PER_SECOND = 90;
const RATE_WINDOW_MS = 1000;
const ID_FORMAT = /^[A-Za-z0-9_-]{1,128}$/;

// Intentionally excludes Ctrl, Alt, Meta, Tab, F-keys, clipboard/paste and
// OS shortcuts. Expand only after verified platform-specific isolation.
const GAME_KEYS = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(letter => `Key${letter}`),
  ...'0123456789'.split('').map(digit => `Digit${digit}`),
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space',
  'ShiftLeft', 'ShiftRight', 'Enter', 'Escape', 'Backspace',
]);

function validId(id: unknown): id is string {
  return typeof id === 'string' && ID_FORMAT.test(id);
}

function validTarget(target: GameTarget): boolean {
  return target != null
    && Number.isSafeInteger(target.processId) && target.processId > 0
    && typeof target.processStarted === 'string' && target.processStarted.length > 0
    && target.processStarted.length <= 128
    && typeof target.executablePath === 'string' && target.executablePath.length > 0
    && target.executablePath.length <= 4096;
}

function sameTarget(expected: GameTarget, observed: GameTarget | null): boolean {
  return observed != null
    && validTarget(observed)
    && expected.processId === observed.processId
    && expected.processStarted === observed.processStarted
    && expected.executablePath === observed.executablePath;
}

function isGameInput(value: unknown): value is GameInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  switch (obj.kind) {
    case 'key':
      return typeof obj.code === 'string' && GAME_KEYS.has(obj.code)
        && typeof obj.pressed === 'boolean'
        && Object.keys(obj).every(key => ['kind', 'code', 'pressed'].includes(key));
    case 'mouse-button':
      return ['left', 'right', 'middle'].includes(obj.button as string)
        && typeof obj.pressed === 'boolean'
        && Object.keys(obj).every(key => ['kind', 'button', 'pressed'].includes(key));
    case 'mouse-move':
      return Number.isSafeInteger(obj.dx) && Number.isSafeInteger(obj.dy)
        && Math.abs(obj.dx as number) <= 150 && Math.abs(obj.dy as number) <= 150
        && Object.keys(obj).every(key => ['kind', 'dx', 'dy'].includes(key));
    default:
      return false;
  }
}

/**
 * One host-controlled stream. A grant never survives a new instance, stream
 * switch, target change, disconnect, loss of focus, expiry or explicit revoke.
 */
export class ControllerPassHostSession {
  private requestPending: ControlRequest | null = null;
  private grantActive: ControllerPassGrant | null = null;
  private stopped = false;
  private paused = false;
  private lastSequence = 0;
  private recentPacketTimes: number[] = [];

  private readonly options: ControllerPassOptions;

  constructor(options: ControllerPassOptions) {
    this.options = options;
    if (!validId(options.streamId) || !validId(options.hostId)) {
      throw new TypeError('Invalid host/stream identity');
    }
    if (typeof options.newGrantId !== 'function' || typeof options.nowMs !== 'function'
      || typeof options.releaseAllInput !== 'function') {
      throw new TypeError('Host callbacks required');
    }
  }

  get status(): 'closed' | 'active' | 'paused' | 'pending' | 'idle' {
    if (this.stopped) return 'closed';
    if (this.grantActive) return this.paused ? 'paused' : 'active';
    return this.requestPending ? 'pending' : 'idle';
  }

  /** Drop expired pending requests and grants even when the viewer sends nothing.
   *  The trusted host should call sweep periodically and before authorization. */
  sweep(): void {
    const now = this.options.nowMs();
    if (!Number.isFinite(now)) throw new Error('Invalid host clock');
    if (this.grantActive && now >= this.grantActive.expiresAtMs) this.endGrant();
    if (this.requestPending && (now < this.requestPending.receivedAtMs
      || now - this.requestPending.receivedAtMs >= REQUEST_TTL_MS)) this.requestPending = null;
  }

  /** An authenticated viewer may request, but cannot grant, remote control. */
  request(requestId: string, viewer: AuthenticatedViewer): ControlRequest {
    this.sweep();
    if (this.stopped || this.grantActive) throw new Error('Controller pass not accepting requests');
    if (!viewer || !validId(requestId) || !validId(viewer.peerId)) throw new TypeError('Invalid viewer/request identity');
    if (viewer.streamId !== this.options.streamId || viewer.peerId === this.options.hostId) {
      throw new Error('Wrong stream or self-control request');
    }
    const now = this.options.nowMs();
    if (!Number.isFinite(now)) throw new Error('Invalid host clock');
    if (this.requestPending && now - this.requestPending.receivedAtMs < REQUEST_TTL_MS) {
      throw new Error('A request is already pending');
    }
    this.requestPending = Object.freeze({ id: requestId, viewerId: viewer.peerId, receivedAtMs: now });
    return this.requestPending;
  }

  /** Requires an explicit, current action from the authenticated stream host. */
  approve(hostId: string, requestId: string, target: GameTarget, ttlMs: number): ControllerPassGrant {
    this.assertHost(hostId);
    const pending = this.requestPending;
    const now = this.options.nowMs();
    if (this.stopped || this.grantActive || !pending || pending.id !== requestId
      || now < pending.receivedAtMs || now - pending.receivedAtMs >= REQUEST_TTL_MS) {
      throw new Error('No valid pending control request');
    }
    if (!validTarget(target)) throw new TypeError('Invalid trusted target identity');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > MAX_GRANT_MS) {
      throw new TypeError('Grant lifetime outside permitted limits');
    }
    const id = this.options.newGrantId();
    if (!validId(id)) throw new TypeError('Invalid grant ID from trusted generator');
    // Defensive copy: callers cannot change target to a different process.
    const trustedTarget = Object.freeze({ ...target });
    this.grantActive = Object.freeze({
      id, streamId: this.options.streamId, hostId: this.options.hostId,
      controllerId: pending.viewerId, target: trustedTarget,
      issuedAtMs: now, expiresAtMs: now + ttlMs,
    });
    this.requestPending = null;
    this.paused = false;
    this.lastSequence = 0;
    this.recentPacketTimes = [];
    return this.grantActive;
  }

  reject(hostId: string, requestId: string): void {
    this.assertHost(hostId);
    if (!this.requestPending || this.requestPending.id !== requestId) {
      throw new Error('No matching control request');
    }
    this.requestPending = null;
  }

  pause(hostId: string): void {
    this.assertHost(hostId);
    if (!this.grantActive) throw new Error('No active control grant');
    if (!this.paused) {
      this.paused = true;
      this.options.releaseAllInput();
    }
  }

  resume(hostId: string): void {
    this.assertHost(hostId);
    if (!this.grantActive || this.options.nowMs() >= this.grantActive.expiresAtMs) {
      this.endGrant();
      throw new Error('Control grant is no longer active');
    }
    this.paused = false;
  }

  revoke(hostId: string): void {
    this.assertHost(hostId);
    this.requestPending = null;
    this.endGrant();
  }

  /** Local event from the native host; an untrusted viewer cannot call it. */
  onControllerDisconnected(peerId: string): void {
    if (this.grantActive?.controllerId === peerId) this.endGrant();
    if (this.requestPending?.viewerId === peerId) this.requestPending = null;
  }

  /** Local event, including stopped stream, OS lock screen or account switch. */
  close(): void {
    this.stopped = true;
    this.requestPending = null;
    this.endGrant();
  }

  /**
   * Host-side gate ONLY. The caller must recheck the foreground window/process
   * after this returns, at the instant the OS native adapter injects input.
   */
  authorizeInput(packet: IncomingControlPacket, viewer: AuthenticatedViewer, environment: HostEnvironment): InputDecision {
    const grant = this.grantActive;
    if (this.stopped || !grant) return { accepted: false, reason: 'not_active' };
    const now = this.options.nowMs();
    if (now >= grant.expiresAtMs || now < grant.issuedAtMs) {
      this.endGrant();
      return { accepted: false, reason: 'expired' };
    }
    if (!environment || environment.streamLive !== true) {
      this.close();
      return { accepted: false, reason: 'stream_closed' };
    }
    if (!sameTarget(grant.target, environment.foregroundTarget)) {
      this.endGrant();
      return { accepted: false, reason: 'target_changed' };
    }
    if (this.paused) return { accepted: false, reason: 'paused' };
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
      return { accepted: false, reason: 'invalid_input' };
    }
    if (!viewer || packet.streamId !== grant.streamId || viewer.streamId !== grant.streamId) {
      return { accepted: false, reason: 'wrong_session' };
    }
    if (packet.controllerId !== grant.controllerId || viewer.peerId !== grant.controllerId
      || packet.grantId !== grant.id) {
      return { accepted: false, reason: 'wrong_controller' };
    }
    if (!Number.isSafeInteger(packet.sequence) || packet.sequence <= this.lastSequence) {
      return { accepted: false, reason: 'replayed' };
    }
    if (!Number.isFinite(packet.sentAtMs) || packet.sentAtMs < now - MAX_PACKET_AGE_MS
      || packet.sentAtMs > now + MAX_FUTURE_MS) {
      return { accepted: false, reason: 'stale' };
    }
    // Even a rejected authenticated packet consumes its sequence number.
    this.lastSequence = packet.sequence;
    if (!isGameInput(packet.input)) return { accepted: false, reason: 'invalid_input' };
    this.recentPacketTimes = this.recentPacketTimes.filter(time => time > now - RATE_WINDOW_MS);
    if (this.recentPacketTimes.length >= MAX_PACKETS_PER_SECOND) {
      return { accepted: false, reason: 'rate_limited' };
    }
    this.recentPacketTimes.push(now);
    return { accepted: true, input: packet.input };
  }

  private assertHost(hostId: string): void {
    if (hostId !== this.options.hostId) throw new Error('Only the stream host can approve or revoke');
  }

  private endGrant(): void {
    if (!this.grantActive) return;
    // Fail closed even if the platform-native release callback throws.
    this.grantActive = null;
    this.paused = false;
    this.lastSequence = 0;
    this.recentPacketTimes = [];
    this.options.releaseAllInput();
  }
}
