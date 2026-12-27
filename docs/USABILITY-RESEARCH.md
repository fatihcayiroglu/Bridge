# Usability, feedback and benchmarking (directive 43)

What Bridge measures about how people use it, how, and what it may say about the result.
Two rules hold over everything here:

- **No outside participants without the owner's approval.** Nobody is recruited, paid, or
  asked to take part in a study until the owner says yes to that study. The automated parts
  below need no participants and run in CI.
- **No claim that Bridge is better than another product without comparable evidence.** A
  comparison needs the same workload, on the same machine class, with enough samples to tell
  a difference from noise (`scripts/bench/compare.mjs`). Even then it is said step by step,
  never as "better overall".

## What exists now, without participants

All of it runs in CI except the timing benchmark (`perf` project), which is run on demand because its numbers only mean something on a quiet, known machine.

| Area | How | Where |
|---|---|---|
| Onboarding evaluation | The first-run tour and the sign-up path are driven end to end in a real browser: the tour must not interrupt a person who already started, must close by its button, Skip and Escape, keep focus inside, stay closed after reload and reopen from the command palette. | `e2e/tests/onboarding.spec.ts`, `onboarding-wizard.spec.ts` (Chromium project) |
| Accessibility testing | axe-core on the real flows (DMs, channel switch, composer, settings, member list, emoji picker, high contrast), plus keyboard-only journeys. | `e2e/tests/a11y.flows.spec.ts` (Chromium), `a11y-keyboard-journeys.spec.ts` (`a11y-keyboard` project), `docs/A11Y_AUDIT_CHECKLIST.md` |
| Task-completion measurements | Each core task (cold and warm start, channel switch, send and see a message, open search and get results, command palette, settings) is timed N times, tied to a real end state, with no fixed sleeps; a step that never reaches its end state fails rather than giving a number. | `e2e/tests/perf-benchmark.spec.ts` (`perf` project) |
| User feedback | People send a problem, idea or praise from Settings → Privacy. Support reads it with `feedback.read`. | `server/routes/feedback.ts`, `client/js/core/settings/FeedbackCard.svelte` |
| Privacy-safe diagnostics | Feedback carries only named facts from a closed list (app, browser and major version, system, language, screen size class, connection, theme), each checked against its shape on the server. The person sees them before sending and can leave them out. No identifier, no IP, no user agent string. The account goes with it only when the person allows an answer. | `DIAGNOSTICS` in `server/routes/feedback.ts` |
| Feedback redaction | Feedback text and client error reports go through one redactor before anything is kept: tokens and keys, e-mail addresses, URL query strings, long secrets, card numbers that pass the Luhn check, phone numbers, IP addresses, and hidden or reordering characters. The person is told how many details were taken out, never what they were. | `server/lib/redact.ts`, `server/routes/client-error.ts` |
| Documented hardware | Every result file records CPU model and count, memory, OS, runtime, CI or not, browser and database, and the commit; never a host name, user name or path. | `scripts/bench/environment.mjs` |
| Equivalent workloads | A workload is named and fingerprinted from its parameters; two runs with different fingerprints are not compared. | `workload()` in `scripts/bench/environment.mjs` |
| Reproducible measurements | Same machine class and work: a step is called faster or slower only if a Mann-Whitney U test gives p < 0.05 with at least 5 samples a side. Different machines: the numbers are shown side by side with what differs, and no verdict. | `scripts/bench/compare.mjs`, `scripts/bench/bench.test.mjs` |

### Taking and comparing a measurement

```bash
# 1. Measure (repeat on the other commit or product with the same settings)
cd e2e && PERF_ITERATIONS=9 npx playwright test --project=perf 2>&1 \
  | node ../scripts/bench/from-perfjson.mjs --product Bridge --browser "chromium 131" > ../before.json

# 2. Compare
node scripts/bench/compare.mjs before.json after.json
```

The comparison prints one line per step, for example
`message_send_visible: Bridge p50 182 ms, Bridge p50 141 ms; Bridge faster (p=0.0012).`

## Competitive benchmarking

Another product is measured only through what any person could do with it: its public
client, on the same machine and network as Bridge, with the same workload (same number of
messages, members, channels and the same steps). The result file uses the same format with
`"product"` set to its name, so `compare.mjs` treats it like any other run. What follows from
that:

- A step only one product has (or that could not be driven the same way) is reported as not
  measured in both, never as a win.
- No product's terms of service are broken to measure it; where they forbid automated use,
  that product is not benchmarked.
- No result is published, in the README, a store listing or anywhere else, without the owner.

No competitor has been measured yet; `docs/` holds no comparative claim.

## Studies with people (need the owner's approval first)

These are written down so they can be run as soon as the owner approves one; none has run.

**Onboarding and usability sessions.** 5 to 8 people per round, each new to Bridge, on their
own device, in their own language. Each is asked to: create an account, join a community from
an invite, send a message and a reply, start a voice call, change one privacy setting, and
send feedback. Measured per task: completed or not, time, number of wrong turns, and a 1-to-5
ease rating; afterwards the System Usability Scale. Sessions are not recorded unless the
participant agrees in writing, and recordings are deleted after notes are taken.

**Accessibility sessions.** As above, with participants who use a screen reader, switch
access, magnification or keyboard only, on the assistive technology they already use.

For any study: written consent, the right to stop at any time, no data beyond what the tasks
need, results kept without names. Participants under 18 take part only with a guardian's
consent and never alone with a researcher.
