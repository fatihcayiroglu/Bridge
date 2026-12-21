# Game SDK and portable community conversion

## Game SDK lab candidate

`BRIDGE_GAME_SDK` defaults off. Use a disposable Bridge instance for this candidate. Its production transport and third-party activation are pending owner approval.

1. Open Settings → Privacy → Game access on the enabled instance. Create a grant for the game ID with the scopes, visibility and expiration you intend to use. The account requires a fresh security proof.
2. Copy the token once into the integration's secret storage. Pass the Bridge URL and token to the example as `BRIDGE_SDK_URL` and `BRIDGE_SDK_TOKEN` through your secret mechanism. Use HTTPS outside loopback and keep tokens out of URLs, process arguments, source files and logs.
3. Run the example from the workspace. The voice request returns your current voice channel and an account count if the grant has `voice:party`. The presence commands require `presence:write`.

```sh
node scripts/game-sdk-example.mjs
node scripts/game-sdk-example.mjs presence "In a match"
node scripts/game-sdk-example.mjs voice
node scripts/game-sdk-example.mjs clear
```

Revoke the grant from the same Settings panel. Revocation hides only activity written by that grant. An account-wide logout invalidates all previously issued grants. A game token cannot authenticate as a Bridge account. The [transport decision](P8-P10-DECISION-OPTIONS.md#1-game-sdk-transport-p8-06--x-p8-d) records the remaining architecture work.

## Offline portable community conversion

Use the owner-authorized P7 community structure export. An optional permission export from the same source describes role overrides. The command validates both manifests before producing JSON on standard output. Output contains invite-only Matrix-shaped rooms or IRC-style channel metadata. It carries no message history or membership assignments.

```sh
node scripts/portable-community-gateway.mjs matrix structure.json --permissions permissions.json > matrix-metadata.json
node scripts/portable-community-gateway.mjs irc structure.json > irc-metadata.json
```

The scripts use the built server modules and have no network dependency. Authorized history transfer, Matrix homeserver import, live IRC bridges and deployment are separate acceptance requirements.
