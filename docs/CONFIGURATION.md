# CONFIGURATION REFERENCE — Bridge v1.123

**No real values appear in this document.** Only names, classes and constraints.

Bridge validates configuration at startup in `server/lib/env.ts` and calls
`process.exit(1)` when a production-critical value is missing or malformed.

---

## 1. Startup validation — verified behaviour

Booting with `NODE_ENV=production` and deliberately weak secrets produces:

```
╔══════════════════════════════════════════════════════════╗
║  [ENV] KRİTİK — Eksik/hatalı ortam değişkenleri          ║
╚══════════════════════════════════════════════════════════╝
  ✗ JWT_SECRET en az 32 karakter olmalı (mevcut: 8)
  ✗ REFRESH_SECRET en az 32 karakter olmalı (mevcut: 12)
  ✗ REDIS_URL production ortamında zorunludur (rate limit, CSRF, socket adapter)
  ✗ AP_ENCRYPTION_KEY production ortamında 64-char hex (32 byte) olmalıdır
  ✗ FEDERATION_SECRET production ortamında en az 32 karakter olmalıdır
  ✗ METRICS_SECRET production ortamında en az 16 karakter olmalıdır
```

Two properties worth stating explicitly, both verified:

1. **Secrets are never printed.** The validator reports the *length* of an offending
   value, never the value. `redact: true` is set on every secret.
2. **It fails loudly, not silently.** A production instance cannot start with a weak
   `JWT_SECRET` — there is no "warn and continue" path for these.

There are **231** distinct `process.env` reads across the server. The table below
covers the production-relevant ones; the rest are tuning knobs with safe defaults.

---

## 2. Classification

### 2.1 Production-required (startup fails without them)

| Variable | Constraint | Notes |
|---|---|---|
| `DATABASE_URL` | required | PostgreSQL connection string |
| `JWT_SECRET` | required, ≥ 32 chars, **secret** | access token signing |
| `REFRESH_SECRET` | required, ≥ 32 chars, **secret** | refresh token signing |
| `REDIS_URL` | required in production | rate limit authority, CSRF, socket adapter |
| `AP_ENCRYPTION_KEY` | 64-char hex (32 bytes), **secret** | federation key encryption at rest |
| `FEDERATION_SECRET` | ≥ 32 chars, **secret** | federation signing |
| `METRICS_SECRET` | ≥ 16 chars, **secret** | protects `/metrics` |

### 2.2 Security-critical (wrong value = security consequence)

| Variable | Why it matters |
|---|---|
| `TRUSTED_PROXY_COUNT` | **Unset ⇒ Bridge does not trust `X-Forwarded-For` at all.** Behind a reverse proxy this makes every client look like one IP, so rate limits and IP bans hit *all users together*. Set it to the exact proxy hop count — too high lets clients forge their own IP. |
| `ALLOWED_ORIGINS` | CORS allowlist. Never `*` in production. |
| `WEBAUTHN_ORIGIN` / `WEBAUTHN_RP_ID` | Passkey origin binding. Multi-origin handling was hardened in v1.122.0. |
| `BASE_URL` / `INSTANCE_URL` | Used in links, in the QR code for another device, federation identity and WebAuthn. A wrong value breaks passkeys and federation trust. |
| `MAX_WS_PER_IP` (default 10) | Per-IP concurrent socket ceiling — **see §4, this has real NAT consequences**. |
| `MAX_UNAUTH_WS_PER_IP` (default 3) | Pre-auth socket ceiling. |
| `MAX_WS_PER_USER` | Per-account socket ceiling. |
| `AUDIT_LOG_KEY` (optional, **secret**) | Seals the administration log and the logs of the communities. Without it the key comes from `JWT_SECRET`. Set it, and keep it away from the database and its backups: whoever has both can rewrite the log. |
| `AUDIT_LOG_PREVIOUS_KEYS` (optional, **secret**) | Earlier values, separated by commas, so that older rows still verify. |
| `SECURITY_CONTACT` (optional) | Comma-separated `mailto:`, `https:` or `tel:` URIs published in `/.well-known/security.txt` (RFC 9116). Anything else stops the start. Without it the file names the project's private advisory page, which is right for holes in Bridge but not for this server's set-up. `SECURITY_ENCRYPTION`, `SECURITY_POLICY` (https URLs) and `SECURITY_LANGUAGES` add the other fields. |
| `DISK_MIN_FREE_MB` (optional) | Below this much free space on the upload disk (default 512, `0` turns the check off) uploads are refused with `507 STORAGE_FULL` and `Retry-After`, before anything is written. A disk that fills anyway (`ENOSPC`, a quota, PostgreSQL's `53100`) gets the same answer instead of a 500. `/api/health/stats` shows the free space. |
| `AUDIT_LOG_HEADS_FILE` (optional) | A file outside the database that gets one line for every sealed row: which log, number, seal, time; nothing anybody did. With it a log whose end was cut off, or that is gone, shows by itself. Put it on another disk or copy it away; whoever can change this file and the database can cut both. Every node writes its own; to verify on one node, or a restored copy, join the files (`cat`). |
| `AUDIT_LOG_RETENTION_DAYS` (optional, not set: for good; at least 180) | How long the logs of the communities are kept. Appeals need them, hence the 180 days. |
| `LEAKED_PASSWORD_RANGE_URL` (optional, not set: off) | A list of leaked passwords that is asked by range, `https` only: your own copy, or `https://api.pwnedpasswords.com/range/`. New passwords that are in it are refused, and who signs in with one is told once. Only the first five signs of the SHA-1 leave the server, never the password, the name or the rest of the digest. If the list does not answer within 2.5 s, the built-in rules alone decide. |
| `OIDC_CLIENT_SECRET`, `SMTP_PASS`, `TURN_*`, `S3/B2/R2` keys, `HCAPTCHA_SECRET`, push keys (`APNS_*`, `VAPID_*`) | Provider credentials — all **secret**. Verify web push for one user with `cd server && npx ts-node scripts/test-push.ts <userId>`. |

**The sealed logs.** The administration log and the log of every community are chains: each row is sealed with a key together with the
one before it. `GET /api/admin/logs/verify`, `GET /api/admin/logs/verify-communities` (both need `audit.verify`) and, for whoever may read the
log of a community, `GET /api/servers/:id/audit-log/verify` say whether they are still what was written. The same from a shell, also for a
database restored from a backup; it only reads, prints the report as the last line, and ends with 1 when something is wrong, 2 when it could not find out:

```bash
cd server && node dist/db/verify-logs.js
```

| Problem | Meaning |
| --- | --- |
| `changed` | The row is not what was written, or belongs elsewhere |
| `missing` | A number is not there |
| `unsealed` | Written after sealing began, but not by this version: by hand, or by an older node during a rolling upgrade |
| `other_key` | Sealed with a key this server does not know: `AUDIT_LOG_PREVIOUS_KEYS` |
| `head_missing` | A seal kept outside the database is not in the log: its end was cut off, or a backup from before is running |
| `cut_changed` | Somebody else than the server says that old rows were let go |

What a chain cannot do:

- It shows, it does not prevent. Whoever may write to the database can still destroy the log.
- Whoever has the key can write a new one. The key belongs neither into the database nor into its backups.
- Without a seal from outside, rows cut off at the end do not show, nor does a log that is gone as a whole (`headsCompared` is 0 then). Use
  `AUDIT_LOG_HEADS_FILE`, or pass one that you kept: `?seq=…&seal=…`. Each head of the administration log is also in the server's log as `admin.log.head`.
- Rows from before migrations 111 and 114 are counted in `beforeSeals` and not vouched for.
- A record written in one transaction with what it records is not in the file itself; the next one of that community stands for it.
- The log of a community goes when the community is deleted; the deletion by an administrator is in the administration log.

After `AUDIT_LOG_RETENTION_DAYS` old rows go from the start, and a sealed cut says up to where, so the rest still verifies. Nothing goes from a
log that is not intact: the server says `audit.log.not_intact` instead. The newest row always stays.

**Administrators.** `users."isAdmin"` is the owner of the installation: may do everything, and only an owner makes or ends another;
one always stays. Everybody else gets roles, in the web panel under “Roles” or with `PUT /api/admin/users/:id/roles/:role`:
`infrastructure`, `security`, `trust_safety`, `moderator`, `support`, `auditor` (reads only), or roles of your own made of the
rights in `server/lib/platformRoles.ts`, for good or for a time. Nobody changes their own roles, gives what they do not have, or
touches somebody who has more. Every change asks for a fresh proof of identity and is in the administration log. Those who were
administrators before migration 112 are owners now; give those a role instead who do not need everything.

### 2.3 Optional (feature degrades or is disabled)

`CDN_PROVIDER` and storage credentials, `WEBP_CONVERT`, `SMTP_*`, `OIDC_*`, `SAML_*`,
`TURN_*`, SFU/mediasoup settings, `ABUSEIPDB_KEY`, AI provider keys
(`GEMINI_API_KEY`, `GROQ_API_KEY`), `S3_BUCKET`/`S3_ENDPOINT` for offsite backup.

Absence disables the feature; it must never weaken a security control.

### 2.4 Tuning (safe defaults, change only with evidence)

`ACCESS_TOKEN_TTL`, `MEDIA_TOKEN_TTL`, `MAX_FILE_SIZE_MB`, `CHUNK_SIZE_MB`,
`MAX_SERVERS_PER_USER`, `MAX_CHANNELS_PER_SERVER`, `LOG_LEVEL`,
`REDIS_COMMAND_TIMEOUT_MS`, `REDIS_RECOVERY_PROBE_MS`, `SFU_NODE_LEASE_MS` (SFU room-owner liveness lease, added with P1),
`REDIS_RECONNECT_MAX_DELAY_MS` (added in v1.123), `AP_INBOX_*` rate limits,
`RL_*` rate-limit knobs, `BACKUP_KEEP_DAYS`.

### 2.5 Development / test only — must never appear in production

| Variable | Purpose |
|---|---|
| `E2E_MAX_WS_PER_IP`, `E2E_MAX_WS_PER_USER` | Raise socket ceilings so load measurement is not clamped by the protection itself |
| `E2E_RL_SOCKET_CONNECT_MAX`, `E2E_RL_SOCKET_HS_MAX`, `E2E_RL_REGISTER_MAX` | Relax rate limits for fixture creation |
| `UI_BASE_URL`, `BASE_URL` overrides in E2E | Test targeting |

These are consumed **only** by `scripts/e2e-server.js`, which is a test harness and is
not part of a production deployment. The production defaults it overrides are
deliberately left unchanged in source.

---

## 3. Secrets handling

- **No private `.env` is committed.** `server/.env` is a local development file and is
  removed before packaging (verified in the v1.123 package scan: `private env = 0`).
- Secrets are injected at runtime (environment / orchestrator secret store).
  `docs/ADR-0012-secrets-management.md` records the decision.
- The validator redacts every secret; logs never contain secret values.

### Rotation

| Secret | Rotation effect | Procedure |
|---|---|---|
| `JWT_SECRET` | All access tokens invalid immediately | Rotate during a maintenance window, or dual-accept old+new briefly. Users re-authenticate. Without `AUDIT_LOG_KEY`, add the old value to `AUDIT_LOG_PREVIOUS_KEYS`. |
| `AUDIT_LOG_KEY` | Rows sealed before are reported as `other_key` | Add the old value to `AUDIT_LOG_PREVIOUS_KEYS` in the same change; also when setting it for the first time (old value: `JWT_SECRET`). |
| `REFRESH_SECRET` | All sessions invalid — every user logged out | Announce first. Highest user impact. |
| `METRICS_SECRET` | `/metrics` scraper must be updated | Update Prometheus config in the same change. |
| `AP_ENCRYPTION_KEY` | **Encrypts federation keys at rest — rotating without re-encrypting makes stored keys unreadable** | Follow `docs/AP_ENCRYPTION_KEY_ROTATION_RUNBOOK.md`. Never rotate ad hoc. |
| `FEDERATION_SECRET` | Peer signature verification breaks until peers refresh | Coordinate with peers. |
| OIDC / SMTP / TURN / storage | Provider-side rotation, then update Bridge | Rotate in the provider, deploy new value, verify, then revoke the old one. |

**No real credential was rotated during this pass** — the procedures above are
documented, not exercised.

---

## 4. The shared-IP (NAT) consequence — MEASURED

`MAX_WS_PER_IP` defaults to **10**. Measured against a server running that production
value, connecting authenticated sockets sequentially from a single IP:

```
SEQUENTIAL connects that succeeded from ONE IP: 10
errors: {"TOO_MANY_CONNECTIONS_FROM_IP": 1}
```

Exactly 10 succeed; the 11th is refused.

**Real-world meaning:** a school, office, dormitory or CGNAT range shares one public
IP. With the default, **at most 10 concurrent Bridge users exist behind that IP** —
the 11th person cannot connect at all. `MAX_UNAUTH_WS_PER_IP = 3` additionally caps
how many can be *connecting* simultaneously.

The related rate-limit note already in `scripts/e2e-server.js` records the same class
of risk for connection rate: 20+ users opening Bridge in the same minute from one
NAT can trip an IP-wide block.

**Not changed in this pass, deliberately.** Raising a DoS control is a security
decision, and the crude fix (a bigger number) weakens protection for genuinely
hostile single-IP floods. The evidence-backed operational mitigation is:

> For any deployment expected to serve users behind shared NAT, set
> `MAX_WS_PER_IP` to a value matching the largest expected concurrent population
> behind one address, **and** set `TRUSTED_PROXY_COUNT` correctly so that per-IP
> accounting uses the real client address rather than the proxy's.

The durable fix is account-aware limiting — keep the strict pre-auth per-IP cap,
keep the per-account cap, and let the *authenticated* per-IP ceiling be higher,
because each authenticated socket is already bounded per user. That is a design
change with security review attached and is recorded as post-beta work, not
smuggled into a release pass.
