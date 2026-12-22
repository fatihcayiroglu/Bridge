# Bridge P8 — Activities V2 Social World Session Presence (V8)

## Scope and isolation

This is a **loopback-only laboratory** addition to the recovered V7 source tree. It does **not** activate Bridge production activities, attach Bridge user authentication, introduce WebRTC/Socket.IO voice, or bypass P7 acceptance. Claude/Codex's newer `f32fa9ea…` integrated source has NOT been reconciled into this recovered tree.

## Session lifecycle

- Joining the social world gives a random, short-lived membership generation bound to the previously issued bearer invitation. The invitation token itself does not expire, and must never be treated as production identity.
- The browser sends `POST /api/room/heartbeat` every 3 seconds when joined. Only the current authenticated member's matching membership ID can renew their lease.
- The authoritative `SocialRoom` stores separate `lastActivityAt` and `lastMovementAt` timestamps. Heartbeats never advance the movement timestamp or sequence and cannot bypass the speed/rate limiter.
- Accepted movements renew presence. Rejected movement, read-only snapshots and rejected heartbeats do not.
- Default inactivity timeout is 15 seconds. The server removes idle members on authenticated requests and by a timer; removal increments room revision, and the server discards their membership generation.
- Rejoining after expiry creates a *new* random membership ID. A stale move, heartbeat, or portal request is rejected even when the demo bearer invitation remains valid.
- If the network disconnects, the browser disables movement and portal controls, clears held keys and keeps polling for recovery. Recovery consults actual server membership first. Expired sessions require an explicit new Join click.
- The room does not store raw keyboard input. The server remains bound to `127.0.0.1` only.

## Tests and limitations

Unit tests verify exact time boundaries, idempotence, monotonic clocks, heartbeat isolation from movement, and rejection of unauthenticated or expired actors. HTTP tests exercise two actual clients, cross-user membership attempts, stale generation reuse and malformed payloads. Mock DOM tests verify connection loss, reconnection lockout and explicit rejoin.

This does not establish production-grade revocation, signed grants, multi-node consistency, network failover, or browser/WebGL pixel acceptance. Real browser and actual cross-machine networking remain **NOT VERIFIED**. The dedicated production feature flag remains disabled.
