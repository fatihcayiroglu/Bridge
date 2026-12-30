// server/plugins/installedPlugins.ts
//
// Plugins that communities installed from the marketplace. Only WebAssembly in the isolated runtime (wasmRuntime.ts), and
// only with BRIDGE_WASM_PLUGINS=true. Each installation runs by itself: it hears what happens in its community, may do
// what was allowed there, and may do it there only. Its failures are not those of the next community.
//
// The database says what runs. It is read again when somebody changes something on this node and every POLL_MS, so what is
// revoked on another node stops here after that time at most.

import { Marketplace } from '../db/repositories/MarketplaceRepository';
import { digestOf, packageMessage, readPackage, signedBy } from '../lib/marketplace/package';
import logger from '../lib/logger';
import { PLUGIN_HOOK_PERMISSIONS, isPluginActionEvent, type PluginActionEnvelope } from './capabilities';
import { loadWasmPlugin, wasmPluginsEnabled, type HookBus, type LoadedWasmPlugin, type WasmPluginManifest } from './wasmPluginHost';
import { runWasmPlugin, type WasmResult, type WasmRunOptions } from './wasmRuntime';

export const POLL_MS = 15_000;
/** Each run is a thread of its own; all communities together get this many at a time. */
const AT_ONCE = 4;

type Handler = (payload: unknown) => void | Promise<void>;
interface Running { versionId: string; permissions: string; plugin: LoadedWasmPlugin }

const running = new Map<string, Running>();
const heard = new Map<string, Map<string, Set<Handler>>>(); // event → community → handlers
const refused = new Set<string>(); // versions that were not what they should be; said once
let bus: HookBus | null = null;
let subscribed: Array<[string, Handler]> = [];
let timer: ReturnType<typeof setInterval> | null = null;
let turn: Promise<void> = Promise.resolve();

let busy = 0;
const waiting: Array<() => void> = [];
async function inTurn(options: WasmRunOptions): Promise<WasmResult> {
  if (busy >= AT_ONCE) await new Promise<void>((go) => { waiting.push(go); }); else busy += 1;
  try { return await runWasmPlugin(options); } finally {
    const next = waiting.shift();
    if (next) next(); else busy -= 1;
  }
}

const communityOf = (payload: unknown): string | undefined => {
  const id = (payload as { serverId?: unknown } | null)?.serverId;
  return typeof id === 'string' && id ? id : undefined;
};

/** What one installation sees of the hooks. */
function busFor(serverId: string, installId: string, name: string): HookBus {
  return {
    on(event, handler) {
      let communities = heard.get(event);
      if (!communities) heard.set(event, communities = new Map());
      let handlers = communities.get(serverId);
      if (!handlers) communities.set(serverId, handlers = new Set());
      handlers.add(handler);
    },
    off(event, handler) {
      const communities = heard.get(event);
      const handlers = communities?.get(serverId);
      handlers?.delete(handler);
      if (handlers?.size === 0) communities!.delete(serverId);
    },
    async emit(event, payload) {
      // The module names the community in what it asks for. Another one than its own is not answered.
      if (!isPluginActionEvent(event) || communityOf((payload as PluginActionEnvelope).payload) !== serverId) {
        logger.warn({ installId, serverId, action: event, event: 'plugins.installed.other_community' }, 'Installed plugin asked for something outside its community.');
        return;
      }
      const asked = payload as PluginActionEnvelope;
      // What it writes carries the name staff let through. A module that chose its own could write as Bridge itself.
      await bus?.emit(event, event === 'plugin:sendMessage' ? { ...asked, payload: { ...asked.payload as object, botName: `🤖 ${name}`.slice(0, 80) } } : payload);
    },
  };
}

/** The version as it was signed and let through, or null. */
async function readVersion(versionId: string): Promise<{ name: string; manifest: WasmPluginManifest; bytes: Uint8Array } | null> {
  const stored = await Marketplace.signed(versionId);
  if (!stored) return null;
  const bytes = Buffer.from(stored.package, 'utf8');
  const read = digestOf(bytes) === stored.digest && signedBy(stored.publicKey, packageMessage(bytes), stored.signature) ? await readPackage(bytes) : null;
  if (!read?.ok || !('wasm' in read.pkg.content)) {
    if (!refused.has(versionId)) logger.error({ versionId, event: 'plugins.installed.not_what_was_signed' }, 'A plugin in the database is not what its publisher signed; it does not run.');
    refused.add(versionId);
    return null;
  }
  const { pkg, pkg: { content } } = read;
  return {
    name: pkg.name,
    manifest: { id: pkg.id.replace('.', '_'), runtime: 'wasm', wasm: 'package.wasm', hooks: content.hooks, permissions: pkg.permissions },
    bytes: new Uint8Array(Buffer.from(content.wasm, 'base64')),
  };
}

function stop(id: string): Promise<void> {
  const one = running.get(id);
  running.delete(id);
  one?.plugin.unload();
  return one?.plugin.idle() ?? Promise.resolve();
}

async function sync(): Promise<void> {
  const wanted = new Map((await Marketplace.runningPlugins()).map((one) => [one._id, { ...one, said: [...one.permissions].sort().join(' ') }]));
  for (const [id, now] of running) {
    const next = wanted.get(id);
    if (!next || next.versionId !== now.versionId || next.said !== now.permissions) void stop(id);
  }
  const read = new Map<string, Awaited<ReturnType<typeof readVersion>>>();
  for (const [id, one] of wanted) {
    if (running.has(id)) continue;
    if (!read.has(one.versionId)) read.set(one.versionId, await readVersion(one.versionId));
    const ready = read.get(one.versionId);
    if (!ready || !bus) continue;
    // Never more than what was agreed to in this community.
    const manifest = { ...ready.manifest, permissions: ready.manifest.permissions.filter((p) => one.permissions.includes(p)) };
    const plugin = loadWasmPlugin({ ready: { manifest, bytes: ready.bytes }, hooks: busFor(one.serverId, id, ready.name), logger, run: inTurn });
    if ('error' in plugin) logger.warn({ installId: id, reason: plugin.error, event: 'plugins.installed.rejected' }, 'Installed plugin rejected.');
    else running.set(id, { versionId: one.versionId, permissions: one.said, plugin });
  }
}

/** One after the other. Whoever changed something may wait for it. */
export function syncInstalledPlugins(): Promise<void> {
  if (!bus) return Promise.resolve();
  turn = turn.then(sync).catch((err: unknown) => {
    // What ran goes on running: without the database nothing can be said about it.
    logger.error({ err, event: 'plugins.installed.sync_failed' }, 'Installed plugins could not be read.');
  });
  return turn;
}

export async function startInstalledPlugins(hooks: HookBus): Promise<void> {
  if (bus || !wasmPluginsEnabled()) return;
  bus = hooks;
  for (const event of Object.keys(PLUGIN_HOOK_PERMISSIONS)) {
    const handler: Handler = (payload) => {
      const id = communityOf(payload);
      for (const one of (id && heard.get(event)?.get(id)) || []) void one(payload);
    };
    hooks.on(event, handler);
    subscribed.push([event, handler]);
  }
  timer = setInterval(() => { void syncInstalledPlugins(); }, POLL_MS);
  timer.unref?.();
  await syncInstalledPlugins();
}

export async function stopInstalledPlugins(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  for (const [event, handler] of subscribed) bus?.off(event, handler);
  subscribed = [];
  await turn;
  await Promise.all([...running.keys()].map(stop));
  bus = null;
}

/** For the health page and the tests: which installations run on this node, and whether one was switched off after failures. */
export const installedPluginState = (): Array<{ installId: string; disabled: boolean }> =>
  [...running].map(([installId, one]) => ({ installId, disabled: one.plugin.isDisabled() }));
export const installedPluginsIdle = async (): Promise<void> => { await Promise.all([...running.values()].map((one) => one.plugin.idle())); };
