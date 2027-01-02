// bot-sdk/src/api.ts — D10-40-03: a TypeScript client for every operation of Bridge's API.
//
// The operations and their types come from docs/api/openapi.yaml (api.generated.ts); this file only speaks HTTP:
//
//   const api = new BridgeApi({ baseUrl: 'https://bridge.example' });
//   await api.signIn('ada', 'password');
//   const servers = await api.call('listMyServers');
//   const audit = await api.call('getServersServerIdAuditLog', { params: { serverId }, query: { limit: 50 } });
//
// A person signs in with a password (or gives a token they have); a bot gives its `Bot …` token. Changes are sent
// with the server's CSRF token, fetched once per sign-in and fetched again when the server says it is stale. Nothing is
// retried behind the caller's back but that: a refusal comes back as a BridgeCallError with its status and code.

import { OPERATIONS, type OperationName, type Operations } from './api.generated';

export { API_VERSION, OPERATIONS, type OperationName, type Operations, type Schemas } from './api.generated';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface BridgeApiOptions {
  /** The server's address, without `/api`: `https://bridge.example`. */
  baseUrl: string;
  /** A person's access token, or a bot's `Bot brg_bot_…`. */
  token?: string;
  /** For tests, or a runtime without a global fetch. */
  fetch?: Fetch;
}

export class BridgeCallError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly body: unknown,
    readonly operation: string,
  ) {
    super(`${operation}: ${status}${code ? ` ${code}` : ''}`);
    this.name = 'BridgeCallError';
  }
}

type Empty = Record<string, never>;
type Part<T, K extends string> = T extends Empty ? { [P in K]?: T } : { [P in K]: T };
type BodyPart<O extends { body: unknown; bodyRequired: boolean }> = [O['body']] extends [never]
  ? { body?: never }
  : O['bodyRequired'] extends true ? { body: O['body'] } : { body?: O['body'] };

/** What a call of `K` takes: its path parameters, its query, its body, and headers of the caller's own. */
export type CallArgs<K extends OperationName> = Part<Operations[K]['params'], 'params'> &
  { query?: Partial<Operations[K]['query']> } &
  BodyPart<Operations[K]> & { headers?: Record<string, string>; signal?: AbortSignal };

type NeedsArgs<K extends OperationName> = Operations[K]['params'] extends Empty
  ? Operations[K]['bodyRequired'] extends true ? true : false
  : true;

const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** The path of `name` with its parameters put in, each encoded. */
export function pathOf(name: OperationName, params: Record<string, string | number> = {}): string {
  return OPERATIONS[name].path.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined || value === null || value === '') throw new TypeError(`${name}: the path needs ${key}`);
    return encodeURIComponent(String(value));
  });
}

function queryOf(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const one of value) search.append(key, String(one));
    else search.append(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export class BridgeApi {
  private readonly base: string;
  private readonly fetcher: Fetch;
  private csrf: string | null = null;
  token: string | undefined;

  constructor(options: BridgeApiOptions) {
    const base = options.baseUrl.replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]+/.test(base)) throw new TypeError('baseUrl must be an http(s) address');
    this.base = base;
    this.token = options.token;
    const fetcher = options.fetch ?? (globalThis.fetch as Fetch | undefined);
    if (!fetcher) throw new TypeError('no fetch: give one in the options');
    this.fetcher = fetcher;
  }

  private authorization(): Record<string, string> {
    if (!this.token) return {};
    return { Authorization: /^Bot /.test(this.token) ? this.token : `Bearer ${this.token}` };
  }

  private async csrfToken(): Promise<string> {
    if (this.csrf) return this.csrf;
    const res = await this.fetcher(`${this.base}/api/v1/csrf-token`, { headers: { ...this.authorization(), Accept: 'application/json' } });
    const body = (await res.json().catch(() => ({}))) as { token?: string; csrfToken?: string };
    const token = body.token ?? body.csrfToken;
    if (!res.ok || !token) throw new BridgeCallError(res.status, 'CSRF_UNAVAILABLE', body, 'csrfToken');
    this.csrf = token;
    return token;
  }

  /** Calls one operation of the API by its name, as docs/api/openapi.yaml describes it. */
  async call<K extends OperationName>(
    name: K,
    ...args: NeedsArgs<K> extends true ? [CallArgs<K>] : [CallArgs<K>?]
  ): Promise<Operations[K]['response']> {
    const given = (args[0] ?? {}) as { params?: Record<string, string | number>; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal };
    const spec = OPERATIONS[name];
    const url = `${this.base}/api/v1${pathOf(name, given.params)}${queryOf(given.query)}`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers: Record<string, string> = { Accept: 'application/json', ...this.authorization(), ...(given.headers ?? {}) };
      let body: BodyInit | undefined;
      if (given.body !== undefined) {
        const raw = given.body;
        const bytes = raw instanceof ArrayBuffer || ArrayBuffer.isView(raw) || (typeof Blob !== 'undefined' && raw instanceof Blob)
          || (typeof FormData !== 'undefined' && raw instanceof FormData) || (typeof URLSearchParams !== 'undefined' && raw instanceof URLSearchParams);
        if (spec.body === 'json' || !bytes) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(raw);
        } else {
          body = raw as BodyInit;
        }
      }
      if (CHANGES.has(spec.method) && this.token && !/^Bot /.test(this.token)) headers['X-CSRF-Token'] = await this.csrfToken();
      const res = await this.fetcher(url, { method: spec.method, headers, body, signal: given.signal });
      const text = await res.text();
      let parsed: unknown = undefined;
      if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = text; }
      }
      if (res.ok) return parsed as Operations[K]['response'];
      const code = typeof parsed === 'object' && parsed !== null ? (parsed as { code?: unknown }).code : undefined;
      // The one thing retried: a CSRF token the server no longer takes is fetched again, once.
      if (res.status === 403 && attempt === 0 && /csrf/i.test(text) && this.csrf) {
        this.csrf = null;
        continue;
      }
      throw new BridgeCallError(res.status, typeof code === 'string' ? code : undefined, parsed, name);
    }
    throw new BridgeCallError(403, 'CSRF', undefined, name);
  }

  /**
   * Signs a person in with their name and password; the token is kept for the calls that follow. A second step
   * (an authenticator's code) goes in `code`; an account that needs another step answers with it and no token.
   */
  async signIn(username: string, password: string, code?: string): Promise<Operations['login']['response']> {
    const answer = await this.call('login', { body: { username, password, ...(code ? { totp_code: code } : {}) } });
    if (answer?.token) {
      this.token = answer.token;
      this.csrf = null;
    }
    return answer;
  }
}
