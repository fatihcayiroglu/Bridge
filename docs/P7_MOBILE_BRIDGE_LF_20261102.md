# P7 generated mobile bridge checkout bytes — 2026-11-02

On Windows with `core.autocrlf=true`, the committed generated bridge has508 LF
lines, but Git checked it out with508 CRLF sequences. The unchanged byte-exact
compiler freshness assertion failed after otherwise successful packaging:
184 passed /1 failed /0 skipped. The first JSON/log is retained under
`outputs/bridge-p7-ios-openurl-evidence-20261102/first-built-crlf-mobile.*`.

Pin only `mobile/capacitor-bridge.js` to `text eol=lf`. Its canonical Git blob,
application logic, build options and freshness assertion remain unchanged.
Verify actual Git checkout with Windows autocrlf enabled, then run the existing
full mobile suite with its packaged-web-root prerequisite. No manual compiler
regeneration or assertion normalization is used for this verification.

An in-place `checkout-index --force` may retain a stat-cached unchanged file;
the first such check retained CRLF and is preserved as a failed preparation
observation. Verify a genuinely fresh Git checkout prefix instead. Existing
checkouts can require rebuilding or refreshing this unmodified generated asset;
never overwrite a developer's uncommitted source work. The fresh Git result is
byte-equal to both the committed blob and compiler output, with zero CRLF.

This separate child preserves #746 exact9db8a107 and its failed native matrix.
It does not repair I07 or claim native/OS/device/startup compatibility. Keep P7
open; no main merge, deployment, #375 import or Abuse Lab B1 change.
