# Dependency advisory repair — 2026-11-02

Fresh audits of the current P7 candidate found moderate advisories despite its
passing high-severity gate. This independent correction keeps the existing
application/authorization code and audit thresholds.

| Package | Selected fixed version | Affected workspaces |
| --- | --- | --- |
| Nodemailer | 10.1.4 | root, server |
| qs | 6.16.1 | root, server |
| fast-uri | 3.1.9 | root, Electron |
| glob | 14.0.2 | root, server, Electron |
| minimatch | 11.0.1 | root, server, Electron |

These are published first-patched versions in the advisories. #374 already
establishes the Nodemailer 10.1.4 floor and fast-uri 3.1.9 correction; its older
lockfiles are not imported over the newer candidate. Existing body-parser,
Multer, Electron and Undici corrections remain. No Node major upgrade, production
migration or cryptographic change is included. E2E's unaffected lock stays intact.

Glob 14/minimatch 11 are major upgrades required by the published fixed ranges.
Their Node 18/20/22+ engines include Bridge's 22.19 minimum; glob keeps its
CommonJS/ESM entry points. Minimatch APIs `AST`/`makeRe` are removed in 11;
Bridge has no direct use of them. The toolchain/type/build/coverage and real
packaging gates must pass rather than assuming every consumer is compatible.
The old version-specific minimatch brace overrides were removed because they
shadowed the new global selection and retained vulnerable 10.2.5. All installed
minimatch copies now resolve to 11.0.1. Electron's glob override targets only
vulnerable 9–14.0.1 copies, preserving unaffected legacy glob 7.

The real installed-library regressions exercise SMTP-envelope construction with
no external transport, hostile query objects, URI scheme/host confusion, and
actual filesystem traversal after cancellation. Before correction: nine failures
and two controls passed; a separate old fast-uri run failed all three adversarial
cases. After correction: **14/14 pass**, zero skipped. Parser identity is checked
separately from Nodemailer's existing SMTP envelope normalization; the initial
quoted-local-part expectation failed and was corrected by adding the exact
parser assertion and explicitly preserving existing envelope sanitization.
Minimatch's case is a compatibility/output-size control, not a timing benchmark
or a claim to reproduce every denial-of-service variant.

Additional local validation: **235/235 release/integrity cases**, **88/88 server
mail/upload cases**, **57/57 Electron cases**, zero failures/skips. Production
server types, strict test types, server/client builds and Electron types pass.
The new tests are part of the mandatory release runner and ownership inventory.
**5,574/5,574 client tests with coverage** also pass, with unchanged all-source
and production-reachable gates. Broader exact-head CI, PostgreSQL/Redis/S3 and real platform gates remain required.

Post-change root/server/Electron/E2E audits pass even at the moderate threshold:
**zero moderate/high/critical findings**. Remaining low findings are 7/6/6/0,
including the unpatched deepmerge chain; no clean-audit or full P7 claim is made.
The main high-severity audit policy is not disabled or weakened. Native first
failures and the remaining expiry/cleanup/platform acceptance work remain open;
no production merge, #375 import, deployment or issue closure is performed.
