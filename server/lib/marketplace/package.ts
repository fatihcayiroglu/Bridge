// server/lib/marketplace/package.ts
//
// A package for the marketplace is one JSON document (docs/MARKETPLACE.md). What the publisher signed are exactly its
// bytes, so nothing has to be brought into a common form first, and the server keeps and hands out those bytes and no others.
// Everything in it is checked here before anybody may look at it; what is not known is refused, not passed over.

import crypto from 'crypto';
import { PLUGIN_ACTION_PERMISSIONS, PLUGIN_HOOK_PERMISSIONS } from '../../plugins/capabilities';
import { checkPluginApiVersion } from '../../plugins/apiVersion';
import { DEFAULT_WASM_LIMITS } from '../../plugins/wasmRuntime';
import { SDK_SCOPES } from '../gameSdk';
import { sanitizeCategories, type TemplateCategory } from '../serverTemplate';

export const KINDS = ['theme', 'plugin', 'game', 'template'] as const;
export type Kind = typeof KINDS[number];
export const CATEGORIES: Record<Kind, readonly string[]> = {
  theme: ['dark', 'light', 'contrast', 'colorful', 'minimal', 'other'],
  plugin: ['moderation', 'welcome', 'fun', 'tools', 'integration', 'other'],
  game: ['action', 'adventure', 'board', 'cards', 'puzzle', 'racing', 'role', 'simulation', 'sports', 'strategy', 'other'],
  template: ['community', 'gaming', 'education', 'work', 'creative', 'technology', 'other'],
};
export const CLIENTS = ['web', 'native'] as const;
/** What a package of a kind may ask for. A kind that is not run cannot ask for anything. */
export const PERMISSIONS: Record<Kind, readonly string[]> = {
  theme: [],
  template: [],
  plugin: [...new Set([...Object.values(PLUGIN_HOOK_PERMISSIONS), ...Object.values(PLUGIN_ACTION_PERMISSIONS)])],
  game: SDK_SCOPES,
};

export const MAX_PACKAGE_BYTES = 1_600_000; // One MiB of WebAssembly in base64, and the words around it.
const MAX_LOOK_BYTES = 64 * 1024;           // LARGEST in prototypes/gpui-client/app/src/appearance.rs
const HANDLE = '[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])';
export const HANDLE_PATTERN = new RegExp(`^${HANDLE}$`);
export const PACKAGE_ID_PATTERN = new RegExp(`^${HANDLE}\\.[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$`);
const VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-([0-9a-z]+(?:\.[0-9a-z]+){0,3}))?$/;

export type Content =
  | { look: Record<string, unknown> }
  | { hooks: string[]; wasm: string; bridgeApi: number }
  | { gameId: string }
  | { icon: string; categories: TemplateCategory[] };
export interface Package {
  id: string; kind: Kind; version: string; name: string; summary: string; description: string; changelog: string;
  category: string; tags: string[]; license: string; homepage: string | null; source: string | null;
  requires: { bridge: string | null; before: string | null; clients: string[] };
  permissions: string[];
  content: Content;
}

// ── Versions ────────────────────────────────────────────────────────────────
export const isVersion = (value: unknown): value is string => typeof value === 'string' && VERSION.test(value);

/** As semver.org orders them: a version for trying comes before the finished one. Both have to be versions. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [VERSION.exec(a), VERSION.exec(b)];
  if (!x || !y) throw new TypeError('not a version');
  for (const i of [1, 2, 3]) if (x[i] !== y[i]) return Number(x[i]) - Number(y[i]);
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1;
  if (y[4] === undefined) return -1;
  const [p, q] = [x[4].split('.'), y[4].split('.')];
  for (let i = 0; i < Math.min(p.length, q.length); i += 1) {
    const [m, n] = [p[i]!, q[i]!];
    if (m === n) continue;
    const [mi, ni] = [/^\d+$/.test(m), /^\d+$/.test(n)];
    if (mi && ni) { if (Number(m) !== Number(n)) return Number(m) - Number(n); continue; }
    if (mi !== ni) return mi ? -1 : 1;
    return m < n ? -1 : 1;
  }
  return p.length - q.length;
}

/** Why this server cannot use the package; empty where it can. */
export function incompatibilities(requires: Package['requires'], bridge: string): string[] {
  const own = bridge.split('+')[0]!.toLowerCase();
  if (!isVersion(own)) return ['unknown_server_version'];
  const why: string[] = [];
  if (requires.bridge && compareVersions(own, requires.bridge) < 0) why.push('needs_newer_bridge');
  if (requires.before && compareVersions(own, requires.before) >= 0) why.push('needs_older_bridge');
  return why;
}

// ── Signatures (Ed25519) ────────────────────────────────────────────────────
const RAW_KEY = /^[A-Za-z0-9_-]{43}$/;
const RAW_SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
export const isPublicKey = (value: unknown): value is string => typeof value === 'string' && RAW_KEY.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
export const digestOf = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');
/** Each kind of message begins differently, so that a signature for one is none for another. */
export const packageMessage = (bytes: Buffer): Buffer => Buffer.concat([Buffer.from('bridge-package/v1\n'), bytes]);
export const publisherMessage = (userId: string, handle: string, publicKey: string): Buffer =>
  Buffer.from(`bridge-publisher/v1\n${userId}\n${handle}\n${publicKey}`);

export function signedBy(publicKey: string, message: Buffer, signature: unknown): boolean {
  if (!isPublicKey(publicKey) || typeof signature !== 'string' || !RAW_SIGNATURE.test(signature)) return false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return crypto.verify(null, message, key, Buffer.from(signature, 'base64url'));
  } catch { return false; } // Not a point on the curve.
}

// ── The document ────────────────────────────────────────────────────────────
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);
// Control characters, and those that turn the direction of writing or cannot be seen: a name must be what it looks like.
 
const HIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/;

class Reader {
  readonly problems: string[] = [];
  say(problem: string): void { if (this.problems.length < 20) this.problems.push(problem); }

  only(where: string, fields: Fields, known: readonly string[]): void {
    for (const name of Object.keys(fields)) if (!known.includes(name)) this.say(`${where}${name.slice(0, 40)}: unknown`);
  }
  text(fields: Fields, name: string, most: number, { needed = false, lines = false } = {}): string {
    const value = fields[name];
    if (value === undefined && !needed) return '';
    if (typeof value !== 'string' || (needed && !value.trim()) || value.length > most || HIDDEN.test(value) || (!lines && value.includes('\n'))) {
      this.say(`${name}: must be ${needed ? '1' : '0'} to ${most} visible characters`);
      return '';
    }
    return value.trim();
  }
  link(fields: Fields, name: string): string | null {
    const value = fields[name];
    if (value === undefined) return null;
    try {
      const url = new URL(String(value));
      if (typeof value === 'string' && value.length <= 300 && url.protocol === 'https:' && !url.username && !url.password) return url.href;
    } catch { /* said below */ }
    this.say(`${name}: must be an https address`);
    return null;
  }
  list(fields: Fields, name: string, most: number, fits: (one: string) => boolean): string[] {
    const value = fields[name];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > most || new Set(value).size !== value.length || !value.every((one) => typeof one === 'string' && fits(one))) {
      this.say(`${name}: not a list of up to ${most} known, different values`);
      return [];
    }
    return value as string[];
  }
}

const LOOK_FIELDS = ['format', 'version', 'name', 'theme', 'accent', 'colors', 'dials', 'picks', 'fonts', 'header'];
/** A look is read by the client, which leaves out what it does not know. Here only its shape is checked, and that it brings no picture. */
function readLook(at: Reader, content: Fields): Content {
  at.only('content.', content, ['look']);
  const { look } = content;
  if (!isFields(look) || look.format !== 'bridge-appearance' || look.version !== 1) {
    at.say('content.look: must be an exported appearance');
    return { look: {} };
  }
  at.only('content.look.', look, LOOK_FIELDS);
  if (Buffer.byteLength(JSON.stringify(look)) > MAX_LOOK_BYTES) at.say('content.look: too large');
  const plain = (name: string, fits: (value: unknown) => boolean): void => {
    const value = look[name];
    if (value !== undefined && !(isFields(value) && Object.entries(value).every(([key, one]) => /^[A-Za-z]{1,40}$/.test(key) && fits(one)))) at.say(`content.look.${name}: not understood`);
  };
  plain('colors', (one) => typeof one === 'string' && /^#[0-9a-f]{6}$/i.test(one));
  plain('dials', (one) => typeof one === 'number' && Number.isFinite(one));
  plain('picks', (one) => typeof one === 'string' && /^[A-Za-z]{1,40}$/.test(one));
  plain('fonts', (one) => typeof one === 'string' && one.length <= 60 && !HIDDEN.test(one));
  if (look.theme !== undefined && !(typeof look.theme === 'string' && /^[a-z]{1,20}$/.test(look.theme))) at.say('content.look.theme: not understood');
  if (look.accent !== undefined && !(typeof look.accent === 'string' && /^(?:[a-z]{1,20}|#[0-9a-f]{6})$/i.test(look.accent))) at.say('content.look.accent: not understood');
  if (look.name !== undefined) at.text(look, 'name', 60);
  if (look.header !== undefined) at.list(look, 'header', 20, (one) => /^[a-z]{1,20}$/.test(one));
  return { look };
}

const WASM_IMPORTS = new Set(['env.memory', 'env.log', 'env.cap_call']);
async function readPlugin(at: Reader, content: Fields, permissions: string[]): Promise<Content> {
  at.only('content.', content, ['hooks', 'wasm', 'bridgeApi']);
  const api = checkPluginApiVersion(content);
  if (!api.ok) at.say('content.bridgeApi: not a version of the plugin interface this server has');
  const hooks = at.list(content, 'hooks', 16, (one) => Object.prototype.hasOwnProperty.call(PLUGIN_HOOK_PERMISSIONS, one));
  if (!hooks.length) at.say('content.hooks: a plugin has to listen to something');
  for (const hook of hooks) if (!permissions.includes(PLUGIN_HOOK_PERMISSIONS[hook]!)) at.say(`content.hooks: ${hook} needs the permission ${PLUGIN_HOOK_PERMISSIONS[hook]}`);
  const wasm = typeof content.wasm === 'string' ? content.wasm : '';
  const bytes = Buffer.from(wasm, 'base64');
  if (!bytes.length || bytes.length > DEFAULT_WASM_LIMITS.maxModuleBytes || bytes.toString('base64') !== wasm) {
    at.say('content.wasm: must be a WebAssembly module of up to 1 MiB in base64');
  } else {
    try {
      const module = await WebAssembly.compile(new Uint8Array(bytes));
      for (const one of WebAssembly.Module.imports(module)) if (!WASM_IMPORTS.has(`${one.module}.${one.name}`)) at.say(`content.wasm: may not import ${`${one.module}.${one.name}`.slice(0, 80)}`);
      if (!WebAssembly.Module.exports(module).some((one) => one.name === 'on_event' && one.kind === 'function')) at.say('content.wasm: must export on_event');
    } catch { at.say('content.wasm: not a WebAssembly module'); }
  }
  return { hooks, wasm, bridgeApi: api.ok ? api.version : 0 };
}

function readTemplate(at: Reader, content: Fields): Content {
  at.only('content.', content, ['icon', 'categories']);
  const categories = sanitizeCategories(content.categories);
  // What would be left out or renamed on use is a mistake in the package, and the reviewer should not have to find it.
  const given = Array.isArray(content.categories) ? content.categories as Array<{ channels?: unknown }> : [];
  const channels = (list: Array<{ channels?: unknown }>): number => list.reduce((n, one) => n + (Array.isArray(one?.channels) ? one.channels.length : 0), 0);
  if (!categories.length || categories.length !== given.length || channels(given) !== channels(categories)) at.say('content.categories: empty, too many, or not understood');
  return { icon: at.text(content, 'icon', 10) || '🌐', categories };
}

/** A game uses the game interface under the name of its package: nobody can ask for access in the name of another one. */
function readGame(at: Reader, content: Fields, id: unknown): Content {
  at.only('content.', content, ['gameId']);
  if (content.gameId !== id) at.say('content.gameId: must be the id of the package');
  return { gameId: String(id) };
}

const FIELDS = ['format', 'formatVersion', 'id', 'kind', 'version', 'name', 'summary', 'description', 'changelog', 'category', 'tags', 'license', 'homepage', 'source', 'requires', 'permissions', 'content'];

export async function readPackage(bytes: Buffer): Promise<{ ok: true; pkg: Package } | { ok: false; problems: string[] }> {
  if (bytes.length > MAX_PACKAGE_BYTES) return { ok: false, problems: ['too large'] };
  let doc: unknown;
  try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { /* said below */ }
  if (!isFields(doc) || doc.format !== 'bridge-package') return { ok: false, problems: ['not a package'] };
  if (doc.formatVersion !== 1) return { ok: false, problems: ['formatVersion: only 1 is known'] };
  const at = new Reader();
  at.only('', doc, FIELDS);
  if (typeof doc.id !== 'string' || !PACKAGE_ID_PATTERN.test(doc.id)) at.say('id: must be publisher.name in small letters, digits and hyphens');
  if (!isVersion(doc.version)) at.say('version: must be like 1.2.3');
  if (!(KINDS as readonly unknown[]).includes(doc.kind)) return { ok: false, problems: [...at.problems, `kind: one of ${KINDS.join(', ')}`] };
  const kind = doc.kind as Kind;
  if (!CATEGORIES[kind].includes(doc.category as string)) at.say(`category: one of ${CATEGORIES[kind].join(', ')}`);
  const permissions = at.list(doc, 'permissions', 20, (one) => PERMISSIONS[kind].includes(one));
  const requires = doc.requires === undefined ? {} : doc.requires;
  if (!isFields(requires)) at.say('requires: not understood');
  const needs = isFields(requires) ? requires : {};
  at.only('requires.', needs, ['bridge', 'before', 'clients']);
  for (const name of ['bridge', 'before']) if (needs[name] !== undefined && !isVersion(needs[name])) at.say(`requires.${name}: must be a version`);
  const content = isFields(doc.content) ? doc.content : {};
  const pkg: Package = {
    id: String(doc.id), kind, version: String(doc.version), category: String(doc.category),
    name: at.text(doc, 'name', 60, { needed: true }),
    summary: at.text(doc, 'summary', 200, { needed: true }),
    description: at.text(doc, 'description', 8000, { lines: true }),
    changelog: at.text(doc, 'changelog', 4000, { lines: true }),
    license: at.text(doc, 'license', 64, { needed: true }),
    tags: at.list(doc, 'tags', 10, (one) => /^[\p{Ll}\p{Lo}\p{N}-]{1,24}$/u.test(one)),
    homepage: at.link(doc, 'homepage'), source: at.link(doc, 'source'),
    requires: {
      bridge: isVersion(needs.bridge) ? needs.bridge : null, before: isVersion(needs.before) ? needs.before : null,
      clients: at.list(needs, 'clients', 2, (one) => (CLIENTS as readonly string[]).includes(one)),
    },
    permissions,
    content: kind === 'theme' ? readLook(at, content)
      : kind === 'plugin' ? await readPlugin(at, content, permissions)
        : kind === 'template' ? readTemplate(at, content) : readGame(at, content, doc.id),
  };
  return at.problems.length ? { ok: false, problems: at.problems } : { ok: true, pkg };
}
