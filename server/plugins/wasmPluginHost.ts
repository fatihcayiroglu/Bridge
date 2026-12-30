/**
 * X-P8-F / P8-08 — WebAssembly plugins inside the existing plugin architecture.
 *
 * A plugin directory whose plugin.json says `"runtime": "wasm"` is loaded here instead of the JS `vm`
 * path. Everything else about the plugin model is unchanged and reused:
 *   · the manifest goes through the same allow-list (plugins/allowlist.ts) and identity check;
 *   · hook subscriptions need the same permissions (PLUGIN_HOOK_PERMISSIONS);
 *   · actions go out as the same signed envelope (makePluginActionEnvelope) and are authorised AGAIN by
 *     plugins/actions.ts against the same PLUGIN_ACTION_PERMISSIONS.
 * What changes is the containment: the module runs in plugins/wasmRuntime.ts (separate worker isolate,
 * wall-clock kill, capped memory, import allow-list, one capability door).
 *
 * Off by default. `BRIDGE_WASM_PLUGINS=true` enables loading; without it a wasm manifest is skipped with a
 * log line. Enabling it is an owner decision (docs/p7-p10-offline/REQUIREMENTS-MATRIX-P8-P10.md, X-P8-F).
 *
 * Module contract (documented for plugin authors in docs/p7-p10-offline/WASM-PLUGINS.md):
 *   export `on_event(eventIndex: i32) -> i32` — called once per subscribed event; `eventIndex` is the
 *   position of the event in the manifest's `hooks` list. Capability 0 (`event:payload`) returns the
 *   event payload as UTF-8 JSON; capabilities 1..n are the actions in WASM_CAPABILITIES, taking a UTF-8
 *   JSON request. Return values are informational only.
 */
import fs from 'fs';
import path from 'path';
import { PLUGIN_ACTION_PERMISSIONS, PLUGIN_HOOK_PERMISSIONS, makePluginActionEnvelope } from './capabilities';
import { runWasmPlugin, type CapabilityHandler, type WasmLimits, type WasmResult, type WasmRunOptions } from './wasmRuntime';

export const WASM_CAPABILITIES = ['event:payload', ...Object.keys(PLUGIN_ACTION_PERMISSIONS)] as const;

/** Consecutive failed runs after which the plugin is switched off until the next load. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** Events waiting for one plugin; beyond this new events are dropped (and logged), never queued unboundedly. */
export const MAX_PENDING_EVENTS = 16;

export interface WasmPluginManifest {
  id: string;
  runtime: 'wasm';
  wasm: string;
  hooks: string[];
  permissions: string[];
}

export interface HookBus {
  on(event: string, handler: (payload: unknown) => void | Promise<void>): void;
  off(event: string, handler: (payload: unknown) => void | Promise<void>): void;
  emit(event: string, payload?: unknown): Promise<void>;
}

export interface WasmLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface LoadedWasmPlugin {
  pluginId: string;
  events: string[];
  unload(): void;
  /** Resolves when every queued event has finished (tests and graceful shutdown). */
  idle(): Promise<void>;
  isDisabled(): boolean;
}

export function wasmPluginsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.BRIDGE_WASM_PLUGINS ?? '').trim().toLowerCase() === 'true';
}

export function isWasmManifest(meta: unknown): boolean {
  return Boolean(meta && typeof meta === 'object' && (meta as { runtime?: unknown }).runtime === 'wasm');
}

export interface LoadOptions {
  /** Where plugin.json lies, for a plugin of the installation. */
  pluginDir?: string;
  meta?: Record<string, unknown>;
  /** Or a plugin that was read and checked elsewhere (plugins/installedPlugins.ts). */
  ready?: { manifest: WasmPluginManifest; bytes: Uint8Array };
  hooks: HookBus;
  logger: WasmLogger;
  limits?: Partial<WasmLimits>;
  /** Test seam. */
  run?: (options: WasmRunOptions) => Promise<WasmResult>;
}

/** Validates the manifest and loads the module bytes. Returns a reason instead of throwing. */
export function readWasmManifest(pluginDir: string, meta: Record<string, unknown>, maxBytes = 1024 * 1024):
  { ok: true; manifest: WasmPluginManifest; bytes: Uint8Array } | { ok: false; reason: string } {
  const id = meta.id;
  const file = meta.wasm;
  if (typeof id !== 'string' || !/^[a-z0-9_-]{2,64}$/.test(id)) return { ok: false, reason: 'bad id' };
  if (typeof file !== 'string' || !/^[A-Za-z0-9._-]{1,128}\.wasm$/.test(file)) return { ok: false, reason: 'wasm must be a .wasm file name in the plugin directory' };
  const hooks = Array.isArray(meta.hooks) ? meta.hooks.filter((h): h is string => typeof h === 'string') : [];
  if (hooks.length === 0 || hooks.length > 16 || hooks.length !== (meta.hooks as unknown[]).length) return { ok: false, reason: 'hooks must be 1..16 event names' };
  const permissions = Array.isArray(meta.permissions) ? meta.permissions.filter((p): p is string => typeof p === 'string') : [];
  const full = path.join(pluginDir, file);
  const rel = path.relative(pluginDir, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'wasm outside plugin directory' };
  let stat: fs.Stats;
  try { stat = fs.statSync(full); } catch { return { ok: false, reason: 'wasm file missing' }; }
  if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return { ok: false, reason: 'wasm file empty or too large' };
  return { ok: true, manifest: { id, runtime: 'wasm', wasm: file, hooks, permissions }, bytes: new Uint8Array(fs.readFileSync(full)) };
}

export function loadWasmPlugin(opts: LoadOptions): LoadedWasmPlugin | { error: string } {
  const read = opts.ready ? { ok: true as const, ...opts.ready }
    : readWasmManifest(opts.pluginDir ?? '', opts.meta ?? {}, opts.limits?.maxModuleBytes);
  if (!read.ok) return { error: read.reason };
  const { manifest, bytes } = read;
  const run = opts.run ?? runWasmPlugin;
  const permissionSet = new Set(manifest.permissions);
  const pluginId = manifest.id;

  // Same capability policy as JS plugins: a hook needs its read permission, an action its write permission.
  const events: string[] = [];
  for (const event of manifest.hooks) {
    const need = PLUGIN_HOOK_PERMISSIONS[event];
    if (!need || !permissionSet.has(need)) {
      opts.logger.warn({ pluginId, hookEvent: event, requiredPermission: need ?? null, event: 'plugins.wasm.hook_denied' }, 'WASM plugin hook denied by capability policy.');
      continue;
    }
    events.push(event);
  }
  const granted = new Set<string>(['event:payload']);
  for (const [action, need] of Object.entries(PLUGIN_ACTION_PERMISSIONS)) if (permissionSet.has(need)) granted.add(action);

  let disabled = false;
  let failures = 0;
  let chain: Promise<void> = Promise.resolve();
  let pending = 0;
  const handlers = new Map<string, (payload: unknown) => void>();

  const runEvent = async (event: string, payload: unknown): Promise<void> => {
    let body: Uint8Array;
    try { body = new TextEncoder().encode(JSON.stringify(payload ?? null)); }
    catch { opts.logger.warn({ pluginId, hookEvent: event, event: 'plugins.wasm.payload_unserialisable' }, 'Event payload could not be serialised.'); return; }
    const capHandlers: Record<string, CapabilityHandler> = { 'event:payload': () => body };
    for (const action of Object.keys(PLUGIN_ACTION_PERMISSIONS)) {
      capHandlers[action] = async (request) => {
        if (disabled) return new TextEncoder().encode('{"ok":false,"error":"plugin unloaded"}');
        let data: unknown;
        try { data = JSON.parse(new TextDecoder().decode(request)); } catch { return new TextEncoder().encode('{"ok":false,"error":"bad json"}'); }
        // plugins/actions.ts re-checks the envelope's permissions; the host never trusts the module.
        await opts.hooks.emit(action, makePluginActionEnvelope(pluginId, permissionSet, data));
        return new TextEncoder().encode('{"ok":true}');
      };
    }
    const result = await run({
      wasm: bytes, entry: 'on_event', args: [manifest.hooks.indexOf(event)],
      capabilityNames: WASM_CAPABILITIES, granted, handlers: capHandlers, limits: opts.limits,
    });
    for (const a of result.audit) if (!a.allowed) opts.logger.warn({ pluginId, capability: a.capability, event: 'plugins.wasm.capability_denied' }, 'WASM plugin used a capability it was not granted.');
    if (result.ok) { failures = 0; return; }
    failures += 1;
    opts.logger.warn({ pluginId, hookEvent: event, reason: result.reason, detail: result.detail, failures, event: 'plugins.wasm.run_failed' }, 'WASM plugin run failed.');
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      disabled = true;
      opts.logger.error({ pluginId, failures, event: 'plugins.wasm.disabled' }, 'WASM plugin disabled after repeated failures.');
    }
  };

  for (const event of events) {
    const handler = (payload: unknown): void => {
      if (disabled) return;
      if (pending >= MAX_PENDING_EVENTS) {
        opts.logger.warn({ pluginId, hookEvent: event, event: 'plugins.wasm.backpressure_drop' }, 'WASM plugin is behind; event dropped.');
        return;
      }
      pending += 1;
      // Runs one at a time per plugin, off the emitter's path: a slow plugin never delays other hooks.
      chain = chain.then(() => (disabled ? undefined : runEvent(event, payload))).catch((err: unknown) => {
        opts.logger.error({ pluginId, err, event: 'plugins.wasm.host_error' }, 'WASM plugin host error.');
      }).finally(() => { pending -= 1; });
    };
    handlers.set(event, handler);
    opts.hooks.on(event, handler);
  }
  opts.logger.info({ pluginId, events, granted: [...granted], event: 'plugins.wasm.loaded' }, 'WASM plugin loaded.');

  return {
    pluginId, events,
    unload() { for (const [event, h] of handlers) opts.hooks.off(event, h); handlers.clear(); disabled = true; },
    idle: () => chain,
    isDisabled: () => disabled,
  };
}
