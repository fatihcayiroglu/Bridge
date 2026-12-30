// server/socket/socketTokenLifetime.ts
//
// A live connection ends when the access token it was opened with expires (15 minutes by default).
// Without a way to hand in the next token, every client was cut off that often, and a voice call
// with it. `auth:renew` gives an open connection a newer token of the SAME account and the current
// token version: exactly what opening a new connection with that token would prove.

import type { Socket } from 'socket.io';
import { Users } from '../db/repositories';
import { sessionStillOpen, verifyToken } from '../middleware/auth';
import { parseTokenVersion } from '../lib/tokenVersion';
import logger from '../lib/logger';

type LiveSocket = Pick<Socket, 'emit' | 'disconnect'> & { tokenV?: number; tokenExp?: number; sessionId?: string };
type Renewal = { ok: true; expiresAt: number } | { ok: false; error: string };

export class SocketTokenLifetime {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly socket: LiveSocket, private readonly userId: string) {
    this.arm();
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!Number.isSafeInteger(this.socket.tokenExp)) return;
    this.timer = setTimeout(() => {
      this.socket.emit('auth:revoked', { reason: 'token_expired' });
      this.socket.disconnect(true);
    }, Math.max(0, Number(this.socket.tokenExp) * 1000 - Date.now()));
    this.timer.unref?.();
  }

  /** The connection ended: hand over the timer to be cleared; no renewal can set another one. */
  release(): ReturnType<typeof setTimeout> | null {
    const timer = this.timer;
    this.timer = null;
    return timer;
  }

  /** A refusal leaves the connection as it was: it still ends with the token it has. */
  async renew(token: unknown): Promise<Renewal> {
    if (typeof token !== 'string' || token.length > 4096) return { ok: false, error: 'invalid' };
    const decoded = verifyToken(token) as { id?: string; v?: number; exp?: number; sid?: string; purpose?: string } | null;
    if (!decoded || decoded.purpose === 'media' || decoded.id !== this.userId || !Number.isSafeInteger(decoded.exp)) {
      return { ok: false, error: 'invalid' };
    }
    try {
      const user = await Users.findById(this.userId);
      // Another session's token would leave this connection open after its own session has ended.
      if (this.socket.sessionId && decoded.sid !== this.socket.sessionId) return { ok: false, error: 'invalid' };
      if (!user || (decoded.v ?? 0) !== parseTokenVersion(user.tokenVersion) || !await sessionStillOpen(decoded)) return { ok: false, error: 'revoked' };
    } catch (err) {
      logger.warn({ userId: this.userId, err: (err as Error)?.message, event: 'socket.token_renewal_unavailable' },
        'A live connection could not check its next token.');
      return { ok: false, error: 'unavailable' };
    }
    // The connection may have ended while the account was read; an older token never shortens it.
    if (this.timer && Number(decoded.exp) > Number(this.socket.tokenExp)) {
      this.socket.tokenV = decoded.v ?? 0;
      this.socket.tokenExp = decoded.exp;
      this.arm();
    }
    return { ok: true, expiresAt: Number(this.socket.tokenExp) * 1000 };
  }
}
