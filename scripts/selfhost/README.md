# Self-host evidence harness (P5)

Proves that Bridge installs and operates the documented way — with evidence from
real processes, not from reading the deployment docs.

| Runner | What it runs | Where |
|---|---|---|
| `run.mjs` | the production build (`node server/dist/index.js`, `NODE_ENV=production`) against its **own** PostgreSQL (initdb) and Redis | locally and in CI |
| `compose.mjs` | the real images (`Dockerfile`, `backup/Dockerfile`) and `docker-compose.yml` with a generated `.env` | CI (needs Docker + registry access) |

## Scenarios (`run.mjs`)

| Scenario | Proves |
|---|---|
| `fresh` | empty database → ready; the whole versioned migration chain applied by boot (SH-01); no warn/error about a missing table |
| `smoke` | two users, server, channel, invite, channel message (socket), DM (socket), protected upload — created through the API and read back |
| `restart` | `SIGTERM` → exit 0; restart → ready; every item of the dataset still readable with fresh logins |
| `config` | production refuses to start (exit ≠ 0, never listens, names the variable) on missing/weak secrets, missing Redis, bad URLs, unreachable PostgreSQL |
| `upgrade` | the previous build (`--previous DIR`) installed both ways operators had it — with its documented `migrate-postgres up`, and boot-only as its image did — data created through its API, then this build boots on that database, completes the chain and serves the data |
| `backup` | `backup/backup.sh` (as shipped) → database dropped and recreated empty, uploads deleted → `backup/restore.sh` → uploads copied back → app ready → original logins and data |
| `crash` | database and server killed (`SIGKILL`) while two people write → PostgreSQL recovers; every confirmed message is there once; sending the others again makes no second copy |
| `migrate` | server or database killed at three points of a first installation → the next start finishes it; the schema is line by line that of an undisturbed installation |
| `upgradecut` | an installation of the previous build with data, upgraded by this one: server or database killed inside the first, a middle and the last new migration; server killed while PostgreSQL still works on its statement; three `migrate-postgres up` next to a starting server → the schema and the data are those of an undisturbed upgrade, every migration ran once |
| `corrupt` | a page of `messages` overwritten → the backup fails and leaves nothing that looks like one; the server answers 5xx, not a shorter history; the earlier backup restores everything |
| `pitr` | WAL archive and base backup (`backup/archive-wal.sh`, `base-backup.sh`) → messages deleted → `restore-to-time.sh` → the state before the deletion; a moment beyond the archive is refused |
| `egress` | every app process ran with `lib/egress-guard.cjs` preloaded; no TCP/TLS connection left the machine during all of the above (with a positive control proving the observer records one) |

```sh
cd server && npm ci && npm run build && cd .. && npm ci && npm run build
# a built checkout of the previous build, e.g. via git worktree
node scripts/selfhost/run.mjs --previous ../bridge-prev
node scripts/selfhost/run.mjs --scenarios fresh,smoke,restart
# macOS with Homebrew: MN_PG_BIN=/opt/homebrew/opt/postgresql@18/bin
node scripts/selfhost/compose.mjs            # Docker host only
```

Statuses: `PASS`, `FAIL`, `BLOCKED`, `SKIPPED`, `MEASURED`. Only PASS passes;
`upgrade` and `upgradecut` without `--previous` are BLOCKED, never PASS (`upgradecut` also when both builds
have the same migrations); the egress check is
BLOCKED unless the smoke dataset was actually created. Reports: `report.json`,
`report.md` under `--out`; app logs under `<work>/logs`.

Harness-only settings: `RL_REGISTER_MAX`, `MAX_REG_PER_HOUR`, `RL_LOGIN_MAX`
raised for fixture creation from one IP. Everything else is the production
default. CI: `.github/workflows/selfhost-evidence.yml`.

A `SIGKILL` is not a power cut: the operating system lives on and writes its
buffers. Nothing here is evidence about disks that lie about having written.

What this is not: a multi-host deployment, TLS termination, object storage
providers, or production data volume.
