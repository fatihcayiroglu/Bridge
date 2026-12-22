# P8 Activities V2 — V9 Private Party Invite Gate (Lab, 2026-11-15)

## Change

A host-controlled, **private social lobby** is available in the isolated
loopback-only demo. The existing 4-district SocialRoom, 10 decorative portals,
Mini Golf game, Controller Pass core and active presence leases are unchanged.

- `client/staging/bridge-core/activities/party-access.ts`: canonical strict
  TypeScript admission state machine, host-only decisions, 60s requests,
  30s single-use approvals, 2s cooldown, privacy flag, explicit revoke.
- `online/server.mjs`: authenticated and membership-bound privacy / request /
  approve / deny / revoke endpoints; private guest snapshot redaction; host
  departure automatically invalidates guest membership and approvals.
- `online/social/client.js`, `online/social/index.html`: accessible host/guest
  invite-management controls and safe disabled states.
- Generated `online/generated/party-access.mjs`: deterministic compile artifact;
  matches canonical TypeScript after running `build-online.mjs`.
- `online/social/tests/party-http.test.mjs`: real loopback HTTP authorization,
  TTL, replay/revoke, impersonation, host departure, private snapshot disclosure.
- `online/social/tests/room-client.test.mjs`: host + guest controls in mocked DOM.

## Scope and limitations

**NOT a production Bridge social feature.** Local demo bearer invitations do not
represent platform friendships or user identities. No global friends list,
Socket.IO session authorization, persistence, E2EE, channel permissions, social
presence across nodes, or live voice is wired in. Avoid opening this server to
public networks. No production feature flag was changed.

## Acceptance requirements for actual Bridge integration

1. Obtain the most recent merged Claude/Codex source (not the recovered 2026-11-12 base).
2. Review account/session/channel authorization, party inviter consent and blocklists.
3. Bind grants to one exact room and authenticated principal, revoke across
   devices and server nodes, and use monotonic/centrally coordinated expiry.
4. Preserve P7 gates, run browser native/Chromium + multi-node and real-media tests.
5. Leave V9 disabled by default in production until all these checks are green.
