# Plugin API versioning (X-P8-F, P8-08)

Added by workstream B on 2 December 2026.

## Contract

A plugin manifest (`plugin.json`, both the JavaScript and the WebAssembly runtime) may declare the Bridge plugin API contract it targets:

```json
{ "id": "my-plugin", "name": "My plugin", "version": "1.0.0", "bridgeApi": 1 }
```

| Manifest | Result |
|---|---|
| No `bridgeApi` field | Legacy manifest, loads as contract 1. All existing plugins are unchanged. |
| Integer within the host's range (currently `1..1`) | Loads; the negotiated contract appears as `bridgeApi` in `GET /api/plugins`. |
| Integer outside the range | Refused by the allow-list before any code or WASM runs; the reason names the supported range. |
| Any other value (`"1"`, `1.5`, `0`, `null`, arrays, objects, booleans) | Refused, never defaulted. |

The range lives in `server/plugins/apiVersion.ts` (`PLUGIN_API_VERSION_MIN`, `PLUGIN_API_VERSION_MAX`). Raising the maximum publishes a new contract. Raising the minimum withdraws an old one and must be listed here with the date and the migration note for plugin authors.

## Contract 1

The capability model of `server/plugins/capabilities.ts` and `allowlist.ts`, the JavaScript sandbox in `loader.ts`, and the WASM module contract in [WASM-PLUGINS.md](../WASM-PLUGINS.md).

## Verification

`server/tests/plugin-api-version.test.ts` and the list-route assertion in `server/tests/plugin-loader-behavior.test.ts`. RED and GREEN logs: `claude-b-plugin-api-version-RED-20261202.log`, `claude-b-plugin-list-api-version-RED-20261202.log`, `claude-b-plugin-api-version-GREEN-20261202.log` in `.evren-handoff/codex-20261122/continuation/evren-takeover/`.

## Not covered

Per-capability version gating (a capability introduced in contract 2) does not exist yet because only contract 1 exists. Rollout of `BRIDGE_WASM_PLUGINS` remains default-off.
