// client/js/core/socket-token-renewal.ts
//
// The server ends a live connection when the access token it was opened with expires (15 minutes by
// default), and a voice call with it. This hands the open connection its next token before that.
// Whatever goes wrong here leaves things as they were: the connection ends with its token, and
// SocketManager signs it in again.

const BEFORE_THE_END_MS = 60_000;
const RETRY_MS = 10_000;
const ACK_MS = 10_000;

export interface RenewalSocket {
  connected: boolean;
  emit(event: string, ...args: unknown[]): void;
}

export interface TokenSource {
  read(): string | null;
  /** Ask for a new one; `false` when there is none now. */
  refresh(): Promise<boolean>;
}

/** How long until `token` should be replaced; `null` when it does not say when it ends. */
export function renewIn(token: string, now = Date.now()): number | null {
  try {
    const part = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '='))) as { iat?: unknown; exp?: unknown };
    if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) return null;
    const life = (Number(claims.exp) - Number(claims.iat)) * 1000;
    // A clock that is behind must not wait for longer than the token lasts at all.
    const left = Math.min(Number(claims.exp) * 1000 - now, life);
    return Math.max(0, left - Math.min(BEFORE_THE_END_MS, life / 4));
  } catch {
    return null;
  }
}

/**
 * Keep `socket`, opened with `token`, signed in. `renewed` is told each token the server took.
 * Returns a function that ends it.
 */
export function keepSignedIn(
  socket: RenewalSocket,
  token: string,
  source: TokenSource,
  renewed: (token: string) => void,
): () => void {
  let over = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const after = (ms: number, run: () => void): void => {
    if (timer) clearTimeout(timer);
    timer = over ? null : setTimeout(run, ms);
  };
  const wait = (): void => {
    const ms = renewIn(token);
    // A server whose tokens end at once is not asked without a pause.
    if (ms !== null) after(Math.max(ms, 1000), () => { void renew(); });
  };
  const renew = async (): Promise<void> => {
    // Another tab or a request may have a newer one already.
    let next = source.read();
    if (!next || next === token) {
      const got = await source.refresh().catch(() => false);
      if (over) return;
      next = source.read();
      if (!got || !next || next === token) return after(RETRY_MS, () => { void renew(); });
    }
    if (!socket.connected) return;
    const offered = next;
    let answered = false;
    after(ACK_MS, () => { answered = true; });
    socket.emit('auth:renew', offered, (answer: unknown) => {
      if (over || answered) return;
      answered = true;
      if ((answer as { ok?: unknown } | null)?.ok !== true) return after(RETRY_MS, () => { void renew(); });
      token = offered;
      renewed(token);
      wait();
    });
  };
  wait();
  return () => {
    over = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
