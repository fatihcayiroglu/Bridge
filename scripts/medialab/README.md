# Bridge media lab

Disposable, reproducible lab for **real** voice/video evidence. Nothing in the
media path is mocked:

| Component | Real / synthetic |
|---|---|
| Bridge nodes A and B (`node server/dist/index.js`, `NODE_ENV=production`, `BRIDGE_MULTI_NODE=true`) | real processes |
| mediasoup workers (one per node, separate RTC port ranges) | real |
| PostgreSQL, Redis, S3 (moto) — reused from `scripts/multinode` | real processes |
| Routing load balancer (`?bridgeNode=` SFU routing, cookie affinity) | real HTTP/WS proxy |
| coturn (`use-auth-secret`, UDP + TCP; no TLS) | real TURN server |
| Clients | real Chromium processes, each **inside its own Linux network namespace**, loading the production web bundle and joining through the real UI |
| Audio / video sources | Chromium fake capture fed with per-client fixtures (`fixtures.py`): a sine tone at 440 + 220·i Hz and a 640x480 video with a per-client identity colour |
| Network impairment | **synthetic**: `impair.py`, a userspace link between each namespace and the host over TUN devices (the host kernel has no `netem`) — real kernel packets, synthetic delay / jitter / loss / bandwidth / blackhole |
| Handoff | synthetic: a second interface + address in the namespace, the old one taken down |

Receivers prove media by what they **decode**: the dominant frequency of each
remote audio track (WebAudio FFT) identifies the sender; the top quarter of
each remote video frame identifies the sender's camera. `getStats()` adds
loss, jitter buffer, concealment, NACK/PLI, bitrate, resolution and the
selected ICE candidate pair (`relay` proves TURN).

## Topology

```
 netns ml0 (10.78.0.2) ─ impair.py ─┐
 netns ml1 (10.78.1.2) ─ impair.py ─┼─ host: 10.77.0.1  LB :3100 → nodes A :3101 / B :3102
 netns mlN (…)          ─ impair.py ─┘         mediasoup A 40000-40999 / B 41000-41999
                                        10.77.0.2  coturn :3478 (relay 50000-50999)
```

Clients cannot reach each other (no IP forwarding) — every packet goes
through the SFU or TURN. `nftables` rules can block the SFU's media ports
(relay-only networks), TURN entirely, or TURN over UDP (forces TURN/TCP).

## Running

Needs root, `/dev/net/tun`, iproute2, nftables, coturn, faketime, Redis,
PostgreSQL binaries, Python 3, a Chromium build (Playwright's) and moto:

```bash
npm run build && (cd server && npm run build)      # production web bundle + server
sudo -E MN_MOTO_SERVER=$(command -v moto_server) \
  node scripts/medialab/run.mjs --scenarios e2e,turn --out /tmp/medialab-report
```

The runner validates `--scenarios`, `--work`, and `--out` **before any lab
resources are created**. Only the explicitly supported scenario names can be
loaded. Unknown/duplicated names, path traversal, and malformed/repeated
options exit with code **2** (`BLOCKED`). Independent report validation also
rejects unknown scenario names, even if their rows say `PASS`. Diagnostic
scenarios (`audio-cost`, `congestion`, `congestion-trace`, `imp04diag`, and `media11`) are
opt-in; the default nine scenarios are unchanged.

Scenarios: `e2e`, `turn`, `impair`, `netchange`, `failover`, `lifecycle`,
`authz`, `multiuser`, `soak` (`SOAK_MINUTES`, default 10;
`IMPAIR_ONLY=interruptions` skips the profile matrix). `congestion` (not in the
default set) repeats a 64 kbit/s squeeze-and-clear on one call
(`CONGESTION_CYCLES`, default 3) and times the return of video in each
direction — the reproduction for the open finding MEDIA-11. Each writes
`report.json` / `report.md`: `PASS`, `FAIL`, `BLOCKED`, `SKIPPED` (never
counted as passing) and `INFO`/measurements. The report is finalized **after** teardown completes (or the 60-second
deadline expires). A failed or timed-out shutdown is recorded as FAIL, and
`check-acceptance.mjs` rejects reports missing explicit teardown PASS evidence.

coturn runs in its own process group (`faketime` may spawn a child). The lab
**never kills a pre-existing TURN listener**, even if its command line points
to the lab-only IP: it may belong to another run. A collision, an unreadable
socket inventory or an unattributable listener blocks startup. After spawning,
the lab requires that the UDP and TCP listeners belong to its own process
group. `stop()` is awaited and verifies that the process group and port
listeners have disappeared; failures invalidate the lab verdict. `TURN-LAB`
checks that the scenario performed its three verified TURN restarts.

CI: `.github/workflows/media-evidence.yml` (weekly + manual). Not part of PR
CI; the fast regression tests for the defects found here are client Vitest
suites in the Quality Gate.

## What the lab does not prove

Perceptual audio/video quality, echo cancellation and noise suppression (no
acoustic path), real Wi-Fi/cellular radios and physical devices, real WAN
behaviour, TURN over TLS, multi-host production topology or production
traffic. See `docs/MEDIA_RELIABILITY.md`.

## Fail-closed MEDIA-11 acceptance gate (P7 V20, 2026-11-15)

The `run.mjs` process returns zero **only** if every explicitly requested
scenario produced at least one PASS and none produced FAIL, BLOCKED or SKIPPED.
INFO-only or empty evidence does not count. The JSON report embeds the requested scenarios, teardown status, and a
structured `verdict` with reasons. A cleanup failure cannot produce green.

The worker candidate acceptance wrapper:

- fails immediately if the baseline 3.26.0 negative control did not reproduce
  the probation sequence defect, either six-trial mode is incomplete, or the
  candidate still displays the defect;
- propagates a nonzero exit from *any* media-lab batch instead of logging it
  and continuing;
- refuses existing result files and validates the new JSON report against the
  exact expected scenario list; and
- requires that every MEDIA-11 cycle started with two-way full-resolution video
  and that the squeeze visibly reduced the receiver video rate before treating
  the following decoded frames as recovery evidence.

Check the logic without starting the media lab:

```bash
node --test scripts/medialab/lib/*.test.mjs
bash -n scripts/medialab/mediasoup-candidate-acceptance.sh
```

`check-acceptance.mjs report report.json media11` validates a result file.
These unit tests and preflight checks do **not** close MEDIA-11: a trusted
worker binary, real congestion, real Chromium peers and full acceptance runs
are still required.

## V21 — MEDIA-11 acceptance evidence completeness

The candidate acceptance pipeline now independently checks *three* distinct
MEDIA-11 PASS records: `M11-04` (warm-up and observed bandwidth constraint),
`M11-01` (A→B recovery), and `M11-02` (B→A recovery). A single passing
scenario label cannot substitute for these records. The post-run report
validator also binds `report.json.selected` to its requested scenario list
and requires the recorded verdict to match the recomputed one.

For `media11`, the independent validator requires both the recorded run
plan at `measurements["media11.media11.plan"].value` and the individual
measurements at `measurements["media11.media11.cycles"].value`. The operator
supplies **four acceptance targets independently of the report**: cycle count,
recovery limit in milliseconds, congestion rate in kbit/s, and minimum
impairment duration in milliseconds. The report must match those four values
exactly; each cycle must have its unique sequential ID, positive warm-up,
nonnegative measured squeezed video rate at most twice the cap, observed
squeeze duration at least the target and recovery timings in both directions.
Replayed cycles, missing measurements and PASS labels alone cannot pass.

```sh
node scripts/medialab/lib/check-acceptance.mjs report \
  /path/to/report.json media11 10 15000 64 20000
```

The candidate acceptance shell pins this to **two separate 10-cycle runs**
with a **15,000 ms** recovery limit, **64 kbit/s** cap and **20-second** squeeze. This is not a request to infer an
acceptance target from mutable report data.

The probation fingerprint is now generated by
`lib/summarize-probation.mjs`, which requires one metadata header and six
**unique trial numbers** (1–6) for each of cleartext/SRTP modes, consistent
nonempty per-consumer packet counters, and correctly labelled SRTP mode.
Missing/duplicate records, wrong-mode samples, and missing observed probes
fail closed. Candidate C1 must still receive probes after C2 is introduced in
all twelve trials; a candidate with `plainRefusedTrials` or
`srtpRefusedTrials` greater than zero cannot pass, even if there were no
sequence discontinuities. The baseline negative control must reproduce the
shared-sequence defect.

These checks are **not a real SFU/Chromium acceptance result**. To claim
MEDIA-11 resolved, supply authenticated worker provenance, run the isolated
network laboratory and record both 10-cycle passes and the broader matrix.

## V22 — MEDIA-11 B-receiver wire evidence (opt-in)

The intermittent IMP-04 A→B deadlock is still **unresolved**. A source-level
hypothesis (probation RTP packets fail to reach Chromium or produce transport-cc)
requires an independently timestamped **receiver-side wire capture**. Do not
interpret more passing unit tests as a successful MEDIA-11 media run.

On a dedicated, authorized lab host with `tcpdump`, root, `/dev/net/tun`,
Chromium, and a **verified mediasoup worker**:

```sh
# Inside an exclusive/clean media lab. This records only the first 96 bytes
# of each UDP packet on B's network namespace, both ingress and egress.
sudo -E IMP04_WIRE_CAPTURE=1 IMP04_SEQ=full \
  node scripts/medialab/run.mjs --scenarios imp04diag \
  --work /tmp/bridge-imp04-v22-work --out /tmp/bridge-imp04-v22-report
```

The scenario starts `ip netns exec ml1 tcpdump -i any -s 96` **after B's
namespace exists and before the call starts** and stops it when the scenario
finishes. It writes `media11-ml1-wire.pcap` and
`media11-ml1-wire.meta.json` under the work directory alongside
`client-trace.jsonl`. The capture is opt-in: if tcpdump cannot start, the
scenario fails; there is no substitute synthetic "wire" evidence. No capture
was made in this recovered/offline build environment.

For a chosen synchronized interval (e.g. `imp04:cleared` through `end`,
using the `tNode` values from `client-trace.jsonl`), run:

```sh
node scripts/medialab/lib/wire-probation.mjs \
  /tmp/bridge-imp04-v22-work/media11-ml1-wire.pcap \
  10.78.1.2 <fromUnixMilliseconds> <toUnixMilliseconds> \
  > /tmp/bridge-imp04-v22-wire-analysis.json
```

The analyzer supports classic tcpdump PCAP with Ethernet, raw IPv4,
Linux cooked v1 and v2, including microsecond/nanosecond timestamps. It counts
probation RTP (SSRC 1234) arriving at B and transport-cc RTCP (`PT=205`,
`FMT=15`) candidates leaving B. Its output is **diagnostic observation, not
an acceptance PASS**. `INSUFFICIENT_CAPTURE` is exit 2. The observation labels must be correlated with the worker's synchronized SFU
probation-send and feedback-processing trace, B's `getStats()` probation
counter, selected ICE route, and the exact failing interval. In particular:

- No probation in B's capture is consistent with H1, **not proof** that SFU
  sent any packets or that the capture observed the actual path.
- Probation received on the wire without candidate feedback is consistent
  with H2, **not proof** that Chromium rejected it; feedback can be delayed
  or routed differently.
- Candidate feedback on the wire does **not** establish that the SFU
  estimator processed it (H3 still needs SFU-side evidence).
- TURN/TCP relaying or another selected path can hide the inner headers;
  those runs need separate path-aware capture/decapsulation.

**Privacy:** raw PCAP is sensitive even with snaplen 96 (IP addresses,
metadata, possible plaintext handshake/header bytes). Keep access restricted;
never commit, push, or include it in a source/handoff ZIP. Report JSON alone
must not disclose user traffic or call contents. Remove captures under the
lab's retention policy after secured analysis. The V22 source ZIP contains
only the tools and unit tests, not recordings.

## V23 — snaplen-aware, header-only TWCC observation

The receiver capture above uses `tcpdump -s 96`. A legitimate long RTCP
transport-wide feedback datagram can have a visible `PT=205/FMT=15` header
while its reported RTCP length extends beyond the bytes stored in the PCAP.
V22 discarded such datagrams and could incorrectly report *no candidate*
feedback. V23 counts this as a **header-only TWCC candidate** when the
visible RTCP/IPv4/UDP headers and declared lengths are consistent **and** the
PCAP record explicitly indicates capture truncation (`caplen < originalLen`).
It does **not** claim full RTCP validation, browser feedback correctness or
SFU processing. Consult `counters.twccHeaderOnlyFromB`,
`counters.truncatedUdpPackets` and each timeline entry's `headerOnly` flag.

Malformed full captures that merely claim larger packet sizes, packets with
invalid IP/UDP lengths, IPv4 fragments without reassembly, and impossible
PCAP timestamp fractions are not treated as positive evidence. Real RTP/RTCP
may still be hidden by TURN or TCP/TLS relays. An observation label is **not**
an acceptance verdict: worker provenance, synchronized browser/SFU evidence,
negative controls and the real 10-cycle candidate acceptance runs remain
required. The new unit fixtures are synthetic and do not resolve MEDIA-11.

## V24 — capture-file integrity and RTP/RTCP classification

Before writing `media11-<netns>-wire.meta.json`, the optional B-side capture
must exit normally after the requested `SIGINT` and produce a structurally
complete, nonempty **classic PCAP**. The check rejects an unexpected snapshot
length, bad magic or version, malformed/truncated records, impossible record
lengths, and a packet-free capture. It scans record headers with bounded memory
and records the number of captured packets. A nonzero `tcpdump` exit is **not**
accepted as evidence. Rejected captures do not receive successful metadata.

The offline analyzer now compares IPv4's declared total length to the PCAP
original on-wire frame length, while allowing legitimate trailing Ethernet
padding. Its probation RTP check rejects RTCP headers and RTP records whose
CSRC list is not fully visible, avoiding false `SSRC=1234` probation counts.
The synthetic V24 tests include negative controls for these cases. None of
these improvements proves correct ICE path selection, media decoding, SFU
feedback processing, or resolution of MEDIA-11; real synchronized media
laboratory evidence remains mandatory.


## V25 — probation/TWCC reverse-flow correlation

The capture includes UDP traffic from B's entire network namespace, not only
one ICE transport. Two valid-looking observations can therefore belong to
**different** calls or network paths. Raw counters (`probationToB`, `twccFromB`)
remain independent packet-header sightings. The new
`twccSameFlowAfterProbe` counter is narrower: it counts TWCC **candidate**
packets sent **after** a probation RTP packet on the exact reverse IPv4/UDP
5-tuple (IP/port B ⇄ remote IP/port). Matching is by packet timestamps, even
when capture record ordering differs. Matching is not inferred from the
client IP alone.

A pair is reported as `PROBATION_AND_TWCC_ON_WIRE` only if at least one
candidate satisfies the reverse-flow/time rule. If both categories appear but
none pair, the analyzer reports `PROBATION_AND_TWCC_UNCORRELATED`, sets
`flowCorrelation: UNPAIRED_OBSERVATIONS`, and exits **2** in CLI mode rather
than misleadingly reporting a paired flow. `flowCorrelation:
REVERSE_FIVE_TUPLE_CANDIDATE_ONLY` and timeline `sameFlowAfterProbe` are
**not proof** that the TWCC report acknowledged the probation packet, that
the capture observed the selected ICE route, or that mediasoup processed it.
TURN/TCP/TLS relays can obscure the relevant flow altogether. Do not use
these counts as a real MEDIA-11 acceptance PASS.

V25 changes only the passive offline analyzer, its synthetic packet fixtures,
and this README. No production SFU, client media, or worker code is changed.

## V26 — time-bounded selected-ICE-path correlation (passive evidence only)

The V25 5-tuple correlation could associate a TWCC header sighting with a
probation packet **many seconds earlier** on the same reused UDP tuple. V26
requires a probe observation no more than **2,000 ms** before the TWCC
candidate by default. It chooses the **latest preceding probe** on that tuple,
not the first one, and sorts observations by their capture timestamp rather
than their record order. This window is only a diagnostic heuristic, not an
SLA for TWCC feedback: delayed legitimate feedback can be reported unpaired.
Use `--feedback-window-ms N` for another strictly positive integer window
(1–60,000 ms); include the value with the report for reproducibility.

On an **authorized Linux lab**, after independently verifying the active
`candidate-pair` in Chromium `getStats()` and its actual observed on-wire
addresses/ports (including any NAT translation), analyze only that path:

```bash
node scripts/medialab/lib/wire-probation.mjs \
  "$B_CAPTURE" 10.78.1.2 "$FROM_UNIX_MS" "$TO_UNIX_MS" \
  --remote-ip 10.77.0.1 --remote-port 41000 --client-port 50000 \
  --feedback-window-ms 2000
```

The sample addresses/ports above are **examples only**, not measured
endpoints. The three selected-path flags are all required when any one is
provided; typos, unknown flags, invalid ports and bad windows fail with exit
code 2. `selectedPath` is copied into the JSON report for an audit trail.
Raw header sightings still appear in `counters.probationToB` and
`counters.twccFromB` across all flows, while
`counters.selectedProbeToB`, `counters.selectedTwccFromB` and
`counters.twccSameFlowAfterProbe` are restricted to the requested path.
`SELECTED_PATH_NOT_OBSERVED` and `SELECTED_PATH_INCOMPLETE` are **not**
acceptance passes and return exit code 2. Reports include
`feedbackWindowMs` and per-candidate `lagFromProbeMs`.

Selected paths must be grounded in the **actual B-side capture and browser
ICE selection**, not guesses about node names or a static container subnet.
A TURN relay, NAT or ICE restart may change the observable endpoint;
re-derive the path for each run. A candidate pair, even with matching path
and time, **does not prove** RTCP TWCC acknowledged the probation packet,
that the browser processed it, or that the SFU estimator consumed it.
These synthetic parser checks are *not* a real MEDIA-11 SFU acceptance test.
Protect any generated report containing network addresses and never commit
raw PCAPs or private user media traffic.

## V27 — derive selected receiver ICE path from the Chromium trace

V26's manual `--remote-ip/--remote-port/--client-port` options require
independent evidence that those endpoints were actually selected throughout
the B receiver's wire-capture interval. Copying stale or guessed endpoints can
produce misleading matched observations. V27 adds an **optional, fail-closed**
Chromium `getStats()` trace binding for the offline wire analyzer:

```bash
node scripts/medialab/lib/wire-probation.mjs \
  "$B_CAPTURE" 10.78.1.2 "$FROM_UNIX_MS" "$TO_UNIX_MS" \
  --trace-file "$LAB_WORK/client-trace.jsonl" \
  --feedback-window-ms 2000 > "$PRIVATE_REPORT"
```

This reads the `imp04diag` B-side browser samples in `client-trace.jsonl`,
selects a single connected peer connection with inbound video and a successful
ICE candidate pair, verifies that its local IP is the explicit B client IP,
that both candidate protocols are UDP and that the local candidate is `host`,
and derives `remoteIp`, `remotePort` and `clientPort`. The analysis **blocks**
when samples are missing, too far apart (5-second maximum by default), the
route/peer connection changes, `selectedCandidatePairChanges` changes or is
unavailable, or multiple video receiving connections are ambiguous. Use
`--trace-pc-id ID` when there are multiple video receiving connections and
you have independently identified the correct one. `--trace-file` cannot be
combined with manually supplied endpoint flags. The JSON result includes
`browserSelectedPathEvidence` with timestamp coverage and sample count.

**Important limitations:** This is *sampled* Chromium stats, not continuous
network evidence. It does not guarantee no unobserved changes between samples.
For TURN, NAT translation, TCP/TLS, obfuscated candidate addresses, or an
ICE path that differs from the receiver's on-wire host IPv4/UDP tuple, this
mode blocks instead of guessing; analyze the path manually with separate
on-wire proof or use relay-specific instrumentation. A matching path still
**does not prove** TWCC acknowledged probation, the browser decoded video,
or mediasoup consumed the feedback. Never commit `client-trace.jsonl`, raw
PCAP captures, or private selected-path reports into source archives.

Unit tests:

```bash
node --test scripts/medialab/lib/*.test.mjs
```

These tests use synthetic browser stats and PCAP only. MEDIA-11 remains OPEN
until the real mediasoup/Chromium failure is reproduced and acceptance passes.

## V28 — bind receiver video RTP to its own ICE transport

An `RTCPeerConnection.getStats()` report can contain **more than one**
`transport` object. Previously `page.js` overwrote a single `pc.pair` field for
each transport encountered. V27's selected-ICE analyzer then treated the *last*
transport (which might belong to audio) as proof of the video receiver's path.
This could make an unrelated UDP five-tuple appear to be the actual receiver's
video transport, even when the capture was otherwise internally consistent.

V28 retains `pc.pair` for older general-purpose media diagnostics, but adds
`pc.transports[]`, including each transport's stable stats ID, selected
candidate pair ID, ICE/DTLS state, pair-change counter and candidate tuple.
It also captures `inbound-rtp.transportId` from Chromium. In trace mode,
`selected-ice-path.mjs` now chooses the **only transport referenced by the
receiver's inbound-video records**. It blocks when transport data is missing,
a video transport ID is absent/ambiguous, the ID has no unique transport,
video transport ICE/DTLS is disconnected, or the transport/pair identity
changes over the evidence interval. A different audio transport's state or
path cannot replace or invalidate an otherwise valid video transport.

**Compatibility:** A V27-era `client-trace.jsonl` lacking `pcs[].transports`
and video `transportId` is **insufficient** for V28 selected-video-path proof.
Re-capture the Chromium trace with the V28 instrumented lab. Do not synthesize
transport IDs or use the legacy aggregate field to bypass the gate. The
manual `--remote-ip/--remote-port/--client-port` mode still exists but requires
separately verified on-wire/browser path evidence.

The result's `browserSelectedPathEvidence` includes `transportId` and
`selectedCandidatePairId` for audit. The sampling and other V27 limitations
remain; this does **not** establish feedback acknowledgement, SFU BWE
processing or successful recovery, and does not resolve MEDIA-11. Run the
synthetic regression suite with `node --test scripts/medialab/lib/*.test.mjs`.


## V29 — Browser measurement-time provenance for MEDIA-11

`imp04diag` now records both runner-side sample collection boundaries
(`tNodeStart`, `tNode`) and Chromium's wall-clock sample time (`s.t`).
The old recorder assigned `tNode` **before** awaiting Chromium `getStats()`,
which could misalign a delayed sample with the PCAP event window.
`selected-ice-path.mjs` selects samples by `s.t`, validates that the browser
measurement falls within the runner collection interval (allowing at most
1 second clock skew on the required single host), rejects duplicated browser
measurement timestamps, and refuses sample errors that overlap the interval
even when the error completes after its end. The per-sample evidence remains
observational: neither the browser timestamp nor an ICE candidate pair proves
that a particular RTP/RTCP packet was received or processed.

**Old `client-trace.jsonl` files missing `tNodeStart` and `s.t` must be
recaptured.** Do not backfill these fields from `tNode` or change sample
bounds to force acceptance; that would conceal the exact timing ambiguity this
change was designed to prevent.

Run regression checks without the SFU:

```sh
node --test scripts/medialab/lib/*.test.mjs
```

## V30 — Per-peer video stats observation time (MEDIA-11)

A single `__mlSample()` sequentially awaits `getStats()` on every tracked
`RTCPeerConnection`. V29's `s.t` is the **end of the entire batch**, not the
instant the selected *video* receiver's ICE stats were read. A later slow
connection could therefore relabel earlier video evidence as if it came from
inside the selected PCAP interval.

The injected Chromium `page.js` sampler now records `statsSampleStartMs` and
`statsSampleEndMs` **per peer connection** around its own `getStats()` promise.
The selected-ICE analyzer filters using the receiving video connection's
`statsSampleEndMs` rather than `s.t`. It requires sane per-PC timestamps within
the same-host collection bounds and no more than **2,000 ms** for that video
`getStats()` call; longer calls are insufficient to establish an instantaneous
ICE-path observation. It also detects duplicate video measurement timestamps,
even if the aggregate batch finishes at different times. A batch may finish
after the window while its video measurement is still correctly included.

**V29 or earlier traces lacking these per-connection fields cannot be used as
V30 ICE-path evidence.** Re-capture the browser trace with this version; do
not fabricate timestamps or relax the gate to make a previous trace pass.
This is instrumentation and evidence-hardening only. `getStats` is sampled,
so short ICE changes between samples may still be missed, and no wire-packet
observation proves browser decode or mediasoup estimator processing.

To check the focused regressions and existing MEDIA-11 suite:

```sh
node --test scripts/medialab/lib/*.test.mjs
```

## V31 — Do not hide rejected receiver getStats calls

`page.js` now includes `statsError: "getStats-rejected"` and the actual
per-PC sampling bounds if an open `RTCPeerConnection.getStats()` rejects.
It deliberately **does not** include the thrown exception text, which could
contain sensitive ICE URLs or application details.

The selected-video-ICE analyzer refuses evidence when such a failure overlaps
the requested PCAP interval. Previously a later, unrelated peer connection
could delay the aggregate `s.t` beyond the interval, hiding a failed receiver
measurement between otherwise good samples. When no `--trace-pc-id` is given,
a failure on any open connection is ambiguous and therefore blocks the proof;
when a specific video PC is selected, a failure on a differently identified
PC does not invalidate that video's measurement. Failures outside the interval
do not poison earlier evidence. Legacy failure records without per-PC timestamps
fail closed if their host collection overlaps the requested window.

This only hardens diagnostic evidence. It does **not** establish that media was
decoded, the SFU processed TWCC, or MEDIA-11 was fixed. Re-capture the trace
with this sampler for reliable failure diagnostics.

## V33 — MEDIA-11 unique cycle and measured squeeze integrity

The independent acceptance gate now binds the real `media11.plan` measurement
(cycles, recovery limit, kbit/s cap and squeeze duration) to four externally
supplied targets. Each cycle record must be numbered exactly 1 through N in
order, and must include a measured, nonnegative receiver video rate under
`2 × congestionKbps`, positive warm-up and measured impairment time at least
`squeezeMs`. The scenario records actual squeeze time around its constrained
sample window. These checks prevent reusing the same passing cycle record or
substituting a Boolean impairment flag for measured conditions. The candidate
acceptance script pins two independent 10-cycle runs at 64 kbit/s for at least
20 seconds, with a 15-second recovery target.

Tests are synthetic/fail-closed gate tests; this is **not** proof that MEDIA-11
is fixed. Re-test in a real privileged Chromium/mediasoup lab to establish the
actual transport recovery and SFU acceptance status.

## V34 — Merge network teardown verification with V33 cycle-evidence gate

The V32 final lab gate correctly rejected a thrown teardown error, but
`Net.down()` silently ignored failures to delete Linux namespaces and the
`medialab` nftables table. This could make an otherwise passing MEDIA-11 run
appear clean while residual network resources contaminated later tests.

V33 checks the actual post-deletion state of every tracked `ip netns` and the
`nft` table. A failed listing or still-present resource fails teardown, even
if a deletion command claimed success. Deleted namespaces are removed from the
controller's registry; unsuccessful removals remain tracked for the final
retry. Previously missing resources are accepted only when *verified absent*.

The lab also records which two loopback addresses it actually created. These
are **kept during intermediate scenario resets**, when SFU/TURN still need
them, and removed only on final lab teardown. Pre-existing addresses are never
removed. Failure to verify address removal invalidates final acceptance.

Regression tests use isolated dummy `ip`/`nft` binaries and do not touch the
host network. They cannot prove Linux has reaped all processes that held a
namespace or that the real mediasoup SFU is stable. Real root/TUN/Chromium
acceptance and independent host process checks remain required. Run:

```sh
node --test scripts/medialab/lib/*.test.mjs
```

## V35 — probation phase provenance (2026-11-15)

Earlier fingerprinting counted **any** discontinuity in C1 as a possible
shared-sequence issue, including gaps observed **before the C2 transport was
created**. Such pre-existing gaps cannot serve as the second-transport
negative control. The deterministic reproducer now emits
`preC2NonContiguous` and `postC2NonContiguous` for each consumer, using a
monotonic clock and a boundary marked immediately before C2 transport
construction (after socket setup). The summarizer requires a consistent
partition of the observed gaps and counts `sharedCounterTrials` only from
C1's **post-boundary** discontinuities. Packet losses or retransmissions
could still cause post-boundary gaps; the indicator alone does not prove
shared state. Actual worker logging and packet traces are still required.

The two six-trial arms must have identical, nonempty worker-path and mediasoup
package metadata. The acceptance wrapper passes its independently selected
worker path to the summarizer; a trace for another binary (or a trace without
a bound worker) is rejected. The header describes the **requested** worker
binary, not a cryptographic attestation that the worker actually executed.
Continue to require operator-provided provenance and SHA-256 verification,
including independent baseline provenance, before claiming real acceptance.

Use the exact V35 command contract:

```sh
node scripts/medialab/lib/summarize-probation.mjs \
  /path/to/reproducer-output candidate /approved/path/to/worker
```

To check this logic without a worker, Chromium, root, or a network namespace:

```sh
node --test scripts/medialab/lib/*.test.mjs
bash -n scripts/medialab/mediasoup-candidate-acceptance.sh
```

This is a **synthetic and source-level proof of correct classification**,
not evidence that the intermittent SFU congestion failure is fixed.

## V36 — refuse foreign Linux network resources (2026-11-15)

This lab uses short fixed names (`ml0`, `ml1`, … and the `inet medialab`
firewall table). Previously startup **deleted an existing namespace/table of the
same name**, even if another service or laboratory invocation had created it;
shutdown also deleted `inet medialab` when this instance had never owned it.
This was unsafe on a shared host and could invalidate MEDIA-11 evidence.

The controller now checks for name collisions and **fails closed** rather than
altering an existing namespace/table. It records firewall ownership only
*after a successful create*, checks name collisions before installing loopback
aliases, and deletes the firewall on shutdown only when it was created by
this instance. It registers a namespace immediately after successful creation
so a later setup failure is still covered by owned-resource cleanup. Client
indices are validated as integers `0..255` (index 0 is required by real
MEDIA-11 scenarios). An inability to list namespaces/firewall tables blocks
setup instead of guessing that the name is available.

`network-resource-ownership.test.mjs` tests these conditions with isolated
mock `ip`/`nft` commands, including foreign-resource preservation, startup
ordering, partial initialization, and idempotent shutdown. **These tests do
not run the real root/TUN/Chromium lab and cannot prove MEDIA-11 recovery.**

## V37 — TURN process ownership and verified shutdown

`lib/turn.mjs` previously killed any `turnserver` whose argv included
`--listening-ip=10.77.0.2`, regardless of which run started it. A failed
`ss` command, or a socket without visible PID, could also be mistaken for an
empty port. V37 makes startup read-only and fail-closed: an occupied endpoint
is a collision, not cleanup permission. Once launched, the TURN server must
own the observed TCP **and** UDP listeners through its detached process group.

`stop()` is asynchronous. It signals only a group whose ownership is verified,
checks that the group's processes and listeners are gone, and keeps unresolved
resources tracked for the final teardown. It also prevents a repeated start
from skipping listener ownership verification. The TURN scenario now awaits
all three planned stop/restart operations rather than racing them.

Ten isolated regressions use a mock `ss` command and disposable test processes;
**no host TURN socket or existing daemon is changed**. These tests verify
ownership and error handling, not actual TURN authentication or packet relaying.
The real two-Chromium/mediasoup acceptance run and MEDIA-11 root-cause fix
remain outstanding.

## V42 — MEDIA-11 recovery requires fresh decoded frames

V41's `rates()` intentionally reports new consumer/transport counters from zero
for continuity of diagnostic bitrate and FPS. **Those historical counters are
not valid proof that a remote video frame was decoded during a post-squeeze
observation interval.** A consumer created between two snapshots can have a
nonzero cumulative `framesDecoded` counter while no frames are currently
flowing, yielding a false MEDIA-11 warm-up or resume PASS.

`rates()` retains the existing aggregate metrics for continuity, but adds
`confirmedVideoFps` and `confirmedVideoInRes`, derived only from a strictly
increasing `framesDecoded` counter on **the same** peer connection, SSRC and
MID in both browser samples. Duplicated stream IDs, counter resets, timestamp
rollback, and newly created consumers cannot establish liveness. The
full-resolution predicate also requires a 640×480 consumer to have newly
decoded at least one frame per second itself; a stale high-resolution stream
cannot borrow FPS from a still-running lower-resolution layer.

The MEDIA-11 warm-up and both A→B / B→A recovery decisions now use these
confirmed metrics. After a fresh consumer is created, the first interval is
inconclusive; the next successful same-consumer interval can prove recovery.
This deliberately favors a conservative failure over a false positive; it does
not require a live SFU to unit-test the counter logic, and the unit tests **do
not** demonstrate that the real intermittent MEDIA-11 SFU stall has recovered.

Run focused regressions: `node --test scripts/medialab/lib/media11-fresh-frame.test.mjs`.

### MEDIA-11 per-peer video evidence (V43)

The decoded-frame acceptance gate uses each receiver peer connection's own
`statsSampleStartMs`/`statsSampleEndMs`, not the `__mlSample()` batch completion
time. A batch can finish later because a different peer was slow. Video
liveness evidence is refused for missing/invalid or overlapping timestamps,
getStats errors, duplicated peer IDs, or intervals/freshness gaps longer than five seconds;
raw bitrate/FPS diagnostics retain their previous behavior for comparison.
These gates do not substitute for a real mediasoup/Chromium congestion run.

### MEDIA-11 receiver/stream identity gate (V44)

Two increasing browser `framesDecoded` counters are insufficient if the
receiver or RTP stream cannot be reliably identified. The MEDIA-11 recovery
predicate now rejects missing/non-integer/non-uint32 SSRCs, malformed or absent
peer-connection IDs, and changing optional `trackIdentifier`, `transportId`,
`codecId`, or `mid` identities. An ICE/DTLS/peer connection explicitly marked
failed, disconnected or otherwise not connected in the **later** snapshot
cannot prove recovery (the earlier snapshot may predate reconnection).

These requirements affect only confirmed video liveness evidence; aggregate
bitrate/FPS remain diagnostic. The browser assigns peer IDs beginning at **0**,
which is valid, and optional RTP metadata that is missing in *both* samples is
still allowed when stable positive SSRC and peer IDs exist. New tests in
`lib/media11-stream-identity.test.mjs` reject false success while preserving
valid streams. This is synthetic acceptance-integrity testing, **not** a real
SFU/Chromium MEDIA-11 pass.

### MEDIA-11 resolution continuity (V45)

`framesDecoded` is cumulative, but `frameWidth` / `frameHeight` describe the
most recently decoded frame. During simulcast upscaling a newly reported
640×480 size does **not** prove that the frames accumulated between two
samples were decoded at 640×480. `confirmedVideoInRes` now requires both
samples of the same identified receiver to report the same positive integer
width and height. Raw diagnostic FPS and confirmed decoded-frame rate stay
unchanged, but ambiguous transitions cannot pass the full-resolution gate.
A subsequent stable interval can prove recovery. The change is covered by
`lib/media11-resolution-continuity.test.mjs`; real SFU acceptance remains open.
