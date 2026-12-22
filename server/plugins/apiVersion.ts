/**
 * X-P8-F / P8-08 — plugin API versioning.
 *
 * A plugin manifest may state the Bridge plugin API contract it was written against as `bridgeApi`,
 * a positive integer. The host implements a contiguous range of contracts and refuses anything else
 * before any plugin code or WebAssembly runs. A manifest without the field predates versioning and
 * is treated as contract 1, so every existing plugin keeps loading unchanged.
 *
 * A malformed value is refused, never defaulted: silently treating `"2"` or `1.5` as 1 would load a
 * plugin against a contract its author did not target.
 *
 * Raising PLUGIN_API_VERSION_MAX is a contract change; lowering PLUGIN_API_VERSION_MIN withdraws a
 * contract. Both belong in docs/p7-p10-offline/features/PLUGIN-API-VERSIONING.md.
 */

export const PLUGIN_API_VERSION_MIN = 1;
export const PLUGIN_API_VERSION_MAX = 1;
/** Contract assumed for manifests that predate the `bridgeApi` field. */
export const LEGACY_PLUGIN_API_VERSION = 1;

export type PluginApiVerdict = { ok: true; version: number } | { ok: false; reason: string };

export function checkPluginApiVersion(meta: object): PluginApiVerdict {
  const raw = Object.prototype.hasOwnProperty.call(meta, 'bridgeApi')
    ? (meta as { bridgeApi?: unknown }).bridgeApi
    : undefined;
  if (raw === undefined) return { ok: true, version: LEGACY_PLUGIN_API_VERSION };
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    return { ok: false, reason: `Geçersiz bridgeApi: ${JSON.stringify(raw) ?? String(raw)} — pozitif tamsayı bekleniyor` };
  }
  if (raw < PLUGIN_API_VERSION_MIN || raw > PLUGIN_API_VERSION_MAX) {
    return {
      ok: false,
      reason: `Desteklenmeyen bridgeApi: ${raw} — bu sunucu ${PLUGIN_API_VERSION_MIN}..${PLUGIN_API_VERSION_MAX} sürümlerini destekler`,
    };
  }
  return { ok: true, version: raw };
}

/** The negotiated contract, or null when the manifest must not load. */
export function pluginApiVersion(meta: object): number | null {
  const verdict = checkPluginApiVersion(meta);
  return verdict.ok ? verdict.version : null;
}
