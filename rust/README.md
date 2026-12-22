# rust/ — shell-independent Bridge services

`bridge-core` provides encrypted local-first storage for future Bridge clients.
It contains the AES-GCM envelope, record store, SQLite backend, send outbox,
operation log, channel reconciliation, draft repository, and confirmed message
history. Shells can adopt the repositories through the existing store, cipher,
and key-provider interfaces.

Draft migration verifies the encrypted copy before asking the shell to clear
the unchanged legacy draft. History writes use atomic record updates so a page
reload, edit, or append can preserve concurrent tombstones. The draft migration
and history mutation paths require a record backend with compare-and-swap,
such as the included SQLite or memory backend.

Design, inventory, porting order, shell integration and security notes:
[`docs/p7-p10-offline/RUST-SHARED-SERVICES.md`](../docs/p7-p10-offline/RUST-SHARED-SERVICES.md).

Build only inside WSL (Windows Smart App Control blocks locally built
executables on the host):

```
wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash rust/scripts/check.sh
```

| Script | Does |
|---|---|
| `scripts/check.sh` | fmt check, clippy `-D warnings`, tests (default + all features), reverse interop, coverage gate 90 % |
| `scripts/gen-vectors.sh` | regenerate `interop/vectors/*.json` from `client/js/core/local-first/` |
| `scripts/negative-controls.sh` | confirm tampered records and migration or history outcomes are rejected |
| `scripts/build.sh` | quick `cargo test --all-features` |
| `scripts/clippy.sh`, `scripts/fmt.sh` | lint / format |

Interop: `interop/gen-vectors.mjs` (JS → vectors → Rust tests) and
`interop/verify-rust-output.mjs` (Rust-written records → JS modules).
The draft and history vectors compare encrypted records byte for byte. The
reverse pass reads Rust records in the production JS repositories and verifies
that JS history replay honours a Rust-written tombstone.
