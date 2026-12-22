# P7 B5 — evidence-safe reports: product-policy decision record (2026-11-07)

**State: OWNER DECISION (open).**
- Migration 085 and the reconciliation report (`P7_B5_085_RECONCILIATION_20261107.md`) stay unchanged until this is decided.
- "Current" below means this branch's code: `claude/p7-integration-wayland`, base `67ae24e0` (`server/lib/reportEvidence.ts`, `routes/messages.ts`, migrations 085/088/090/093).
- "#572" means the alternative on the main-based line (`c6f3aac7`).

| Question | Current (this branch) | #572 | Recommended |
|---|---|---|---|
| What is captured | Bounded copy taken at report time: text (≤ 4000 characters), author id and display name, message type, createdAt/editedAt, attachment name and type. Never bytes or URL, encrypted payloads, reactions, embeds or reply quotes | Text (≤ 4000), author, timestamps, file name and type | Keep current scope. It is the minimum a moderator needs to judge what was reported |
| When capture is enabled | Always | Only with `REPORT_EVIDENCE_SNAPSHOT=1`; off by default | **Always on**, for every new report. A report that can be edited away afterwards does not protect the person who reported it. The decisive control is retention, below. Offer an operator kill switch (default on) only if a deployment cannot lawfully store it |
| Who can access it | Holders of MANAGE_MESSAGES/ADMIN in the report's channel (same check as the queue). Not in the reporter's data export | similar | Keep. Add access to the moderation audit log if not already logged (verify) |
| Are ordinary messages retained because of it | No: only the report row holds the copy; the message keeps its own lifecycle | No | Keep: no message is retained longer because it was reported |
| Retention | Until resolve or dismiss, then `MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS` (default 90), then scrubbed by the retention job | none (kept indefinitely while the row exists) | **30 days after resolve** (the 10-28 matrix's recommendation), configurable. Open reports keep evidence until resolved |
| Account erasure (reported author) | Author id and name anonymized by a trigger; the text stays, as it does on `messages` (ANONYMIZE) | nothing | Keep anonymization. Text: keep while the report is open, then follow retention. Erasure must not let an author delete evidence of an open report |
| Message deletion | Report and evidence outlive the message (message foreign key dropped) | report deleted with the message (cascade) | **Survive deletion** (current). Otherwise deleting the message destroys the report |
| Report row retention | Defined by 088 (channel retention) and the retention job | not defined | Keep current; document the report-row lifetime next to the evidence lifetime |
| Legal hold | none | none | Not in P7 unless the owner requires it. If required, add a per-report hold flag that pauses scrubbing, audited |

## Consequences
- **Privacy:** evidence is a second copy of possibly personal text. A bounded scope, moderator-only access, scrubbing after resolve, and author anonymization on erasure limit that copy to what moderation needs and to a fixed time.
- **Abuse prevention:**
  - Without capture, an abuser can edit or delete the message after being reported, and the moderator sees the cleaned version.
  - Without survival of deletion, deleting the message erases the report.
  - Both are the abuse cases B5 exists to stop.
- **Recommended trade-off:** always capture, survive deletion, scrub 30 days after resolution, anonymize the author on erasure, no legal hold in P7.
- **Changes the recommendation needs:**
  - Retention 90 → 30 days: a default change, no migration.
  - Optional kill switch: an application flag, no migration.
  - Neither touches 085.

## Owner questions
1. Confirm always-on capture, or require #572's off-by-default posture.
2. Retention after resolve: 30 days (recommended), 90 days (current) or another value.
3. Confirm erasure behaviour: anonymize the author, keep the text until retention.
4. Confirm reports survive message deletion.
5. Legal hold: in P7 scope or not.
