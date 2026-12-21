# WebAssembly plugin host

The experimental host is disabled by default. In an isolated development environment, `BRIDGE_WASM_PLUGINS=true` enables the loader. The existing plugin allowlist and directory identity checks still apply.

The manifest declares `runtime` as `wasm`, `id` as the directory name, `wasm` as a module filename in that directory, `hooks` as subscribed events and `permissions` as the capabilities granted to the plugin. The module exports `on_event(i32) -> i32`. Its argument is the event's zero-based index in `hooks`.

The only imports are host-owned `env.memory`, `env.log` and `env.cap_call`. The runtime limits memory, request and response size, capability calls and elapsed time. The plugin receives its event as UTF-8 JSON through capability zero. Action indexes follow `WASM_CAPABILITIES` in `server/plugins/wasmPluginHost.ts`. The application rechecks each action's permission. Treat the experimental action index ordering as tied to the Bridge release.

Unloading removes the plugin's subscriptions and revokes new action dispatch. Graceful shutdown waits for outstanding work before closing shared dependencies. The flag stays off pending rollout approval.
