import { createHash } from 'node:crypto';

export interface DesktopCoreAccount {
  readonly origin: string;
  readonly accountId: string;
}

interface Authority extends DesktopCoreAccount {
  readonly tokenDigest: string;
}

export interface DesktopCoreProcess {
  request(operation: 'session.status' | 'session.erase'): Promise<unknown>;
  close(): Promise<void>;
}

interface RequestDetails {
  readonly id: number;
  readonly url: string;
  readonly method: string;
  readonly requestHeaders: Record<string, string>;
}

interface CompletedRequest {
  readonly id: number;
  readonly url: string;
  readonly method: string;
  readonly statusCode: number;
  readonly fromCache: boolean;
}

interface Dependencies {
  verify(origin: string, authorization: string, signal: AbortSignal): Promise<string | null>;
  create(account: DesktopCoreAccount): DesktopCoreProcess;
  report(kind: 'startup' | 'cleanup' | 'erasure'): void;
}

const AUTH_READ = new Set(['/api/me', '/api/csrf-token', '/api/servers', '/api/dm', '/api/rtc/ice-config']);
const LOGOUT = new Set(['/api/logout', '/api/refresh/logout']);
const MAX_DELETE_RECEIPTS = 8;
const DELETE_RECEIPT_MS = 120_000;
const MAX_RETIRED_TOKENS = 8;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function desktopCoreAccountKey(account: DesktopCoreAccount): string {
  return hash(`bridge-electron-account-v1\0${account.origin}\0${account.accountId}`);
}

export function desktopCoreOriginKey(origin: string): string {
  return hash(`bridge-electron-origin-v1\0${origin}`);
}

function accessClaim(headers: Record<string, string>): { authorization: string; accountId: string } | null {
  const authorization = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
  if (!authorization || authorization.length > 8192) return null;
  const jwt = /^Bearer [A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(authorization);
  if (!jwt) return null;
  // Group 1 always participates in this match, but noUncheckedIndexedAccess
  // cannot know that, and Buffer.from rejects `string | undefined`.
  const encoded = jwt[1];
  if (!encoded) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || !('id' in value)) return null;
    const accountId = value.id;
    if (typeof accountId !== 'string' || !accountId || accountId.length > 256) return null;
    // This claim correlates the credential. Only `/api/me` can authorize it.
    return { authorization, accountId };
  } catch {
    return null;
  }
}

function sameAccount(a: DesktopCoreAccount | null, b: DesktopCoreAccount): boolean {
  return a?.origin === b.origin && a.accountId === b.accountId;
}

export class DesktopCoreSessions {
  private authority: Authority | null = null;
  private probe: { authority: Authority; controller: AbortController } | null = null;
  private active: { account: DesktopCoreAccount; process: DesktopCoreProcess } | null = null;
  private readonly retired = new Set<string>();
  private readonly deletes = new Map<number, { url: string; account: DesktopCoreAccount; expires: number }>();
  private serial = Promise.resolve();
  private work = 0;
  private stopping = false;

  constructor(private readonly deps: Dependencies) {}

  get hasWork(): boolean {
    return this.active !== null || this.probe !== null || this.work > 0;
  }

  observeTrustedRequest(origin: string, request: RequestDetails): void {
    if (this.stopping) return;
    const url = new URL(request.url);
    if (url.origin !== origin || url.search || url.hash) return;
    if (request.method === 'POST' && LOGOUT.has(url.pathname)) {
      this.retire(true);
      return;
    }
    const authRead = request.method === 'GET' && AUTH_READ.has(url.pathname);
    const erase = request.method === 'DELETE' && url.pathname === '/api/account';
    if (!authRead && !erase) return;
    const claim = accessClaim(request.requestHeaders);
    if (!claim) return;
    const account = { origin, accountId: claim.accountId };
    const tokenDigest = hash(claim.authorization);
    if (this.retired.has(tokenDigest)) return;
    if (erase) {
      if (!sameAccount(this.authority, account)) return;
      const now = Date.now();
      for (const [id, deletion] of this.deletes) {
        if (deletion.expires < now) this.deletes.delete(id);
      }
      if (this.deletes.size < MAX_DELETE_RECEIPTS) {
        this.deletes.set(request.id, { url: request.url, account, expires: now + DELETE_RECEIPT_MS });
      }
      return;
    }
    if (this.authority?.tokenDigest === tokenDigest && this.authority.origin === origin && this.active) return;
    if (this.probe?.authority.tokenDigest === tokenDigest && this.probe.authority.origin === origin) return;
    this.probe?.controller.abort();
    const controller = new AbortController();
    const probe = { authority: { ...account, tokenDigest }, controller };
    this.probe = probe;
    void this.deps.verify(origin, claim.authorization, controller.signal)
      .then(verified => {
        if (this.probe !== probe) return;
        if (verified !== account.accountId) {
          this.probe = null;
          return;
        }
        this.enqueue('startup', async () => {
          if (this.probe !== probe || this.stopping) return;
          this.probe = null;
          if (this.authority && !sameAccount(this.authority, account)) this.block(this.authority.tokenDigest);
          this.authority = probe.authority;
          if (this.active && sameAccount(this.active.account, account)) return;
          await this.closeActive();
          // A navigation or logout can intervene while the old child exits.
          if (this.authority !== probe.authority || this.stopping) return;
          const process = this.deps.create(account);
          this.active = { account, process };
          try {
            const status = await process.request('session.status');
            if (!status || typeof status !== 'object' || !('userId' in status) ||
                status.userId !== desktopCoreAccountKey(account)) {
              throw new Error('Sidecar account mismatch');
            }
          } catch (error) {
            if (this.active?.process === process) await this.closeActive();
            if (error && typeof error === 'object' && 'code' in error && error.code === 'account-erased') {
              this.block(probe.authority.tokenDigest);
              if (this.authority === probe.authority) this.authority = null;
            }
            throw error;
          }
        });
      })
      .catch(() => {
        if (this.probe === probe) this.probe = null;
      });
  }

  finishRequest(request: CompletedRequest): void {
    const deletion = this.deletes.get(request.id);
    this.deletes.delete(request.id);
    if (!deletion || deletion.expires < Date.now() || request.url !== deletion.url ||
        request.method !== 'DELETE' || request.statusCode !== 200 || request.fromCache !== false) return;
    const { account } = deletion;
    const authority = this.authority;
    if (authority && sameAccount(authority, account)) this.block(authority.tokenDigest);
    if (this.probe && sameAccount(this.probe.authority, account)) {
      this.block(this.probe.authority.tokenDigest);
      this.probe.controller.abort();
      this.probe = null;
    }
    if (sameAccount(this.authority, account)) this.authority = null;
    this.enqueue('erasure', async () => {
      if (this.active?.account.origin === account.origin && !sameAccount(this.active.account, account)) {
        // Another account on this origin holds the same device-database lease.
        await this.closeActive();
      }
      const active = this.active;
      if (active && sameAccount(active.account, account)) this.active = null;
      const process = active && sameAccount(active.account, account) ? active.process : this.deps.create(account);
      try {
        await process.request('session.erase');
      } finally {
        await process.close();
      }
    });
  }

  discardRequest(id: number): void {
    this.deletes.delete(id);
  }

  retire(blockToken = false): void {
    if (blockToken && this.authority) this.block(this.authority.tokenDigest);
    if (blockToken && this.probe) this.block(this.probe.authority.tokenDigest);
    this.probe?.controller.abort();
    this.probe = null;
    this.authority = null;
    if (this.active || this.work > 0) this.enqueue('cleanup', () => this.closeActive());
  }

  stop(): Promise<void> {
    this.stopping = true;
    this.deletes.clear();
    this.retire();
    return this.serial;
  }

  private block(tokenDigest: string): void {
    this.retired.add(tokenDigest);
    const oldest = this.retired.values().next().value;
    if (oldest && this.retired.size > MAX_RETIRED_TOKENS) this.retired.delete(oldest);
  }

  private async closeActive(): Promise<void> {
    const previous = this.active;
    this.active = null;
    if (previous) await previous.process.close();
  }

  private enqueue(kind: Parameters<Dependencies['report']>[0], action: () => Promise<void>): void {
    this.work++;
    this.serial = this.serial.then(action).catch(() => this.deps.report(kind))
      .finally(() => { this.work--; });
  }
}
