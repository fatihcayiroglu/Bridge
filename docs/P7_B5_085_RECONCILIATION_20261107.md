# P7 B5 — migration 085 reconciliation (2026-11-07)

**State: BLOCKED (owner).** Two different migrations share number 085. This branch (`claude/p7-integration-wayland`, base `67ae24e0`, the #497 / Wayland closure-candidate stack) keeps its own 085 unchanged. Nothing was added, renamed or overwritten.

Compared files:
- **This branch:** `server/db/migrations_pg/085_message_report_evidence.sql` and its rollback.
- **The main-based line:** #572 at `c6f3aac7b5ad11d57824f8e427957c204565d11c`, cited by `P7_CLOSURE_MATRIX_20261028.md` §7, with its rollback and `server/lib/reportEvidence.ts`.

## Schema
| Aspect | This branch (085) | #572 (085) |
|---|---|---|
| Columns in both | `evidenceCapturedAt`, `evidenceText`, `evidenceTextTruncated`, `evidenceAuthorId`, `evidenceAuthorName`, `evidenceFileName`, `evidenceFileType` | same |
| Message timestamps | `evidenceMessageCreatedAt`, `evidenceMessageEditedAt` | `evidenceCreatedAt`, `evidenceEditedAt`: **different names, not compatible** |
| Only here | `evidenceMessageType`, `evidenceScrubbedAt` | — |
| Length bounds | text ≤ 4000; authorId ≤ 256; authorName ≤ 256; type ≤ 32; fileName ≤ 512; fileType ≤ 255 | text ≤ 4000; authorName ≤ 200; fileName ≤ 200; fileType ≤ 200 (stricter on three fields); no authorId bound |
| Timestamp ranges | four timestamps bounded to (0, 2^53−1] | none |
| Lifecycle constraint | text requires `evidenceCapturedAt`; `evidenceScrubbedAt` requires every evidence field NULL | none |
| Message foreign key | **dropped**: reports outlive the message | kept (`ON DELETE CASCADE` deletes the report with the message) |
| Account erasure | `BEFORE DELETE ON users` trigger anonymizes the snapshot author (`deleted-user`, empty name); the text stays | none |
| Rollback | locks `users` and `message_reports`. Refuses if any evidence or scrub stamp exists, or if a report references a deleted message. Then drops all objects and restores the foreign key | refuses if any evidence exists, then drops the columns and the constraint |

## Behaviour (application)
| Aspect | This branch | #572 |
|---|---|---|
| Capture enabled | always (no flag) | only with `REPORT_EVIDENCE_SNAPSHOT=1`; **off by default** |
| Retention | until resolve or dismiss, plus `MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS` (default 90), then a retention job scrubs | none |
| Thread replies, channel visibility, channel retention | further migrations 088, 090, 093 | not present |

## Verified on this branch
- `verify-migration-rollback.js --ordered` on a disposable PostgreSQL 16.15 at head `211b7575`: 085 `LOSSLESS_PASS`; the chain gate rc 0.
- Live tests: see the integration checkpoint (`test:pg` on the same head).

## What each line requires that the other lacks
- **#572 → this branch:** the production enable flag and the off-by-default posture. The stricter 200-character bounds are a choice; no requirement document gives a reason for 200.
- **This branch → #572:** scrub lifecycle and retention, erasure anonymization, survival of message deletion, the message type, the thread-reply and channel-visibility follow-ups, and bounded timestamps.

## Owner decisions (unchanged from the 10-28 matrix, decision 1)
These are exactly the points where the lines differ. Each line already embodies one answer.
1. **Production default:** capture always on (this branch) or behind an off-by-default flag (#572).
2. **Retention after resolve:** 90 days (this branch) or the matrix's recommended 30. A retention window needs no schema change; it is the `MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS` default.
3. **Erasure precedence:** this branch anonymizes the author but keeps the text, matching `messages` ANONYMIZE.
4. **Legal hold:** neither line implements one.
5. **Hard-delete cascade:** this branch drops the foreign key (evidence outlives the message); #572 cascades.

## Recommendation (not applied)
- Keep this branch's 085, because the selected base's later migrations (088, 090, 093) depend on its column names.
- If the owner wants #572's off-by-default posture, add an application flag defaulting to off. That needs **no migration** and no renumbering.
- If the owner wants stricter name bounds, add them in a **new** migration after 095 with a data check, never by editing 085.
- #572's 085 must **not** be applied to this line: its column names conflict.

## Re-verification at `4992d12512c114d3377d7c170fe6c1490d321ca8` (2026-11-07)
- Both 085 files on this branch are unchanged since base `67ae24e0` (`git diff --name-only 67ae24e0 HEAD` returns nothing for them). Neither migration was edited or combined.
- SHA-256 (first 16 hex digits) of the blobs:

| Variant | `085_message_report_evidence.sql` | `rollback/085_message_report_evidence.down.sql` |
|---|---|---|
| this branch | `f67d7669cdbfeb6a` | `79e5753834f08dd1` |
| #572 `c6f3aac7` | `081f849e7cbd33b8` | `7989cd912fcc7e7b` |

- Spot-checked against source: the renamed timestamps (`evidenceMessageCreatedAt` vs `evidenceCreatedAt`), the dropped `message_reports_messageId_fkey`, the `BEFORE DELETE ON users` trigger, #572's `REPORT_EVIDENCE_SNAPSHOT === '1'` flag, and the 90-day `MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS` default. All match the tables above.
- The retention policy stays an owner decision (D7). Nothing is chosen here.
