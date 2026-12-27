# Release stages and support (directive 44)

Bridge moves through six stages. Each has entry and exit criteria in
[`docs/release/stages.json`](release/stages.json); `scripts/release/stage-gate.mjs` checks them against an
evidence file that people write, and a criterion with no evidence is never met.

```bash
node scripts/release/stage-gate.mjs validate                       # the stages themselves are sound
node scripts/release/stage-gate.mjs enter alpha --evidence ev.json  # may alpha start?
node scripts/release/stage-gate.mjs exit alpha --evidence ev.json   # may it end?
```

| Stage | Who | Enters when (in short) | Leaves when (in short) |
|---|---|---|---|
| Internal testing | the owner and close collaborators | required workflows green on the exact commit at the first attempt; register valid; a restore proven | no open blocker; core journeys done by hand on each desktop platform |
| Closed alpha | 5–10 invited people | internal exited; **owner approved the invitations**; known limits given; someone on call | 14 days; no data loss; no critical security incident; postmortems closed; no open blocker |
| Closed beta | 20–50 invited people | alpha exited; **owner approved recruiting**; alerting; load test with hardware recorded; per-IP limit set on purpose | 28 days; p95 stable; accessibility suites green; no open blocker |
| Public beta | open sign-up | beta exited; **owner approved opening and publishing**; legal texts published by the owner; multi-instance or a maintenance window; help and support in place; security.txt valid | 56 days; three browser engines green plus real Safari by hand; no open blocker |
| Release candidate | public beta users | public beta exited; **owner approved**; only fixes from here; workflows green; installers signed with the owner's certificates | 7 days with no fix needed; upgrade from and rollback to the previous stable on each platform |
| Stable | everyone | rc exited; **owner approved publishing**; changelog entry; release manifest matches what is published | replaced by the next stable; a patch goes back through rc |

Nothing is published and nobody is recruited without the owner (rule 28): every stage after internal testing has
`owner_approval` as an entry criterion, and `validate` fails if one is missing.

## Where things stand

- **Internal testing** is where Bridge is. No later stage has started.
- **Installers:** Windows NSIS (x64, arm64; install, repair by running it again, uninstall from the system),
  macOS DMG/ZIP, Linux AppImage, DEB and Snap are built by CI and started automatically
  (`desktop-native-gates.yml`; `docs/CROSS_PLATFORM_RELEASE_READINESS.md`). Upgrades go through the in-app updater
  (`electron/updater.ts`, `docs/DESKTOP_AUTO_UPDATE.md`).
- **Signed distribution** needs code-signing certificates (Windows) and an Apple Developer ID; both cost money and
  are the owner's to obtain. Until then builds are unsigned and the updater stays off for them
  (`electron/updatePolicy.ts`), so nobody can push code to installed clients through an unsigned feed.
- **Update integrity:** a signed feed binds every download to the publisher; an unsigned one is refused unless the
  build was made as an explicit unsigned channel (`electron/tests/updatePolicy.test.ts`).
- **Reproducible builds:** the server release archive is byte-for-byte reproducible from the same source
  (`scripts/deterministic-zip.js`, tested in `scripts/release-integrity.test.js`) and carries a content manifest.
  Desktop and mobile installers are not reproducible yet; electron-builder and the platform signers add timestamps.
- **Self-hosted servers:** `scripts/selfhost/bridgectl.sh` upgrades (backup first, previous image back if the new
  one is not ready), repairs and uninstalls (data kept unless deleted with an exact confirmation);
  see `DEPLOYMENT_GUIDE.md`.

## Support

| Need | Where |
|---|---|
| Onboarding | first-run tour (`e2e/tests/onboarding.spec.ts`) |
| Help center, FAQ, troubleshooting, account recovery | Settings → Help (`client/js/core/settings/tabs/HelpTab.svelte`), same content for operators in `docs/HELP.md` |
| Support tickets | feedback with "you may answer me" ticked; support answers from the admin panel's Feedback tab, the person sees answers under Privacy (`server/routes/feedback.ts`) |
| Migration guides | `MIGRATION.md`, `MIGRATION_GUIDE_S3.md`, `docs/POSTGRES_MIGRATION.md`, `docs/P7_D3_RELEASE_UPGRADE_PATH.md` |
| Self-hosting | `DEPLOYMENT_GUIDE.md`, `KURULUM.md`, `docs/CONFIGURATION.md`, `docs/BACKUP-RESTORE.md` |
| Changelog | `CHANGELOG.md` (an entry for the version is a stable entry criterion) |
| Localization | 10 languages with key and placeholder parity checked in CI (`npm run check:i18n`); only Turkish and English were read by native speakers |
| Vulnerability disclosure | `SECURITY.md`; `/.well-known/security.txt` served by every server (`server/lib/securityTxt.ts`) |
| Independent audit preparation | `docs/AUDIT-PREPARATION.md` |
