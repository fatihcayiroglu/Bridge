#!/usr/bin/env bash
# mediasoup worker candidate acceptance (MEDIA-11). See docs/MEDIASOUP_331_WORKER_ACQUISITION.md.
#
# Refuses to run unless a supplied worker binary passes every pre-execution check against an owner-supplied
# SHA-256. Then runs, strictly serially on an exclusive media lab:
#   0. behavioural fingerprint: probation reproducer on the BASELINE worker (negative control, must show the defect)
#      and on the CANDIDATE worker (must not)                                      [stops here if the candidate fails]
#   1. media11: original 20-cycle protocol (2 x 10 cycles)
#   2. impair (full profile matrix incl. narrow links, IMP-04, interruptions 2/5/10/20/40 s), 3 repetitions
#   3. imp04diag full sequence, 6 attempts: transport-first and producer-first recovery orders alternate
#   4. e2e, turn, multiuser, lifecycle, authz, netchange, failover
# Before and after every batch the lab footprint must be empty; the worker SHA-256 is re-checked before every batch.
# Never signals a process it did not start; never downloads anything.
#
# Usage:
#   EXPECTED_WORKER_SHA256=<64 hex> WORKER_BIN=<path> WORKER_PROVENANCE=<record file> [CANDIDATE=/var/tmp/wtM31] BASELINE=<3.26.0 tree> BASELINE_WORKER=<3.26.0 worker> \
#     [OUT=/tmp/p7logs/m31-accept] scripts/medialab/mediasoup-candidate-acceptance.sh [--verify-only]
set -u
CANDIDATE=${CANDIDATE:-/var/tmp/wtM31}
OUT=${OUT:-/tmp/p7logs/m31-accept}
BASELINE_WORKER=${BASELINE_WORKER:-}
BASELINE=${BASELINE:-}
WORKER_BIN=${WORKER_BIN:-}
EXPECTED=${EXPECTED_WORKER_SHA256:-}
# Diagnostic profile selections are only applicable to standalone lab runs.
unset IMPAIR_ONLY IMPAIR_PROFILES
mkdir -p "$OUT"; STATUS=$OUT/status
note() { echo "$(date -u +%FT%TZ) $*" | tee -a "$STATUS"; }
blocked() { note "BLOCKED: $*"; exit 2; }

verify_worker() {
  [ -n "$WORKER_BIN" ] || blocked "WORKER_BIN not set (no authorized 3.31.0 worker supplied)"
  [[ "$EXPECTED" =~ ^[0-9a-f]{64}$ ]] || blocked "EXPECTED_WORKER_SHA256 missing or malformed (owner must supply it with the artifact)"
  [ -f "$WORKER_BIN" ] || blocked "worker not found: $WORKER_BIN"
  local sha; sha=$(sha256sum "$WORKER_BIN" | cut -d' ' -f1)
  [ "$sha" = "$EXPECTED" ] || blocked "worker SHA-256 $sha != expected $EXPECTED"
  file -b "$WORKER_BIN" | grep -q "ELF 64-bit LSB.*x86-64" || blocked "not an ELF x86-64 executable: $(file -b "$WORKER_BIN")"
  [ -x "$WORKER_BIN" ] || blocked "worker not executable"
  [ -z "$(find "$WORKER_BIN" -perm /6000)" ] || blocked "worker is setuid/setgid"
  [ -z "$(find "$WORKER_BIN" -perm /022)" ] || blocked "worker is group/other-writable"
  local owner; owner=$(stat -c %u "$WORKER_BIN")
  [ "$owner" = 0 ] || [ "$owner" = "$(id -u)" ] || blocked "worker owned by uid $owner (must be root or the invoking user)"
  [ -n "${WORKER_PROVENANCE:-}" ] && [ -s "$WORKER_PROVENANCE" ] || blocked "WORKER_PROVENANCE record missing or empty (acquisition route, source, approver, time)"
  grep -qi "approv" "$WORKER_PROVENANCE" && grep -qi -E "route|source" "$WORKER_PROVENANCE" || blocked "WORKER_PROVENANCE must name the acquisition route/source and the approver"
  ldd "$WORKER_BIN" 2>&1 | grep -q "not found" && blocked "unresolved libraries: $(ldd "$WORKER_BIN" | grep 'not found')"
  for f in scripts/medialab/repro/probation-shared-seq.mjs scripts/medialab/scenarios/imp04diag.mjs scripts/medialab/scenarios/media11.mjs scripts/medialab/lib/summarize-probation.mjs scripts/medialab/lib/probation-sequence.mjs; do
    [ -f "$CANDIDATE/$f" ] || blocked "candidate worktree lacks $f: bring it to an integration HEAD >= 9166b29c and reapply the exact 3.31.0 pin"
  done
  local ver; ver=$(node -p "require('$CANDIDATE/server/node_modules/mediasoup/package.json').version" 2>/dev/null)
  [ "$ver" = "3.31.0" ] || blocked "candidate mediasoup package is '$ver', expected 3.31.0"
  local integ; integ=$(node -p "require('$CANDIDATE/server/package-lock.json').packages['node_modules/mediasoup'].integrity")
  [ "$integ" = "sha512-q0Vuw2ID+kxmgG7BtNcGVvkWxyUI2iAdVkgxLi/xOHsPaMYMijNiKfmjf5gd31Bhb58DeL9i5uclgmTH+V6m+Q==" ] || blocked "lockfile integrity mismatch: $integ"
  note "VERIFIED worker=$WORKER_BIN sha256=$sha type='$(file -b "$WORKER_BIN" | cut -c1-80)' package=3.31.0 candidateHEAD=$(git -C "$CANDIDATE" rev-parse HEAD) lockSha256=$(sha256sum "$CANDIDATE/server/package-lock.json" | cut -c1-16)"
  { echo "== provenance"; cat "$WORKER_PROVENANCE"; echo "== file"; file "$WORKER_BIN"; echo "== ldd"; ldd "$WORKER_BIN"; echo "== node"; node --version; } > "$OUT/worker-provenance.txt" 2>&1
}

footprint() {
  echo "runs=$(pgrep -f '^node scripts/medialab/run.mjs' | wc -l) pg=$(pgrep -f 'postgres -D /var/lib/postgresql/bridge-mn' | wc -l) turn=$(pgrep -f 'turnserver .*--listening-ip=10.77.0.2' | wc -l) moto=$(pgrep -f moto_server | wc -l) redis=$(pgrep -af redis-server | grep -v ':16380' | wc -l)"
}
clean() { [ "$(footprint)" = "runs=0 pg=0 turn=0 moto=0 redis=0" ]; }

verify_baseline() {
  [ -n "$BASELINE" ] || blocked "BASELINE tree (with its own 3.26.0 Node library) not set"
  [ -x "$BASELINE_WORKER" ] || blocked "BASELINE_WORKER is not executable"
  local ver
  ver=$(node -e 'console.log(require(process.argv[1]).version)' "$BASELINE/server/node_modules/mediasoup/package.json" 2>/dev/null)
  [ "$ver" = "3.26.0" ] || blocked "baseline mediasoup package is '$ver', expected 3.26.0"
  for f in scripts/medialab/repro/probation-shared-seq.mjs scripts/medialab/lib/probation-sequence.mjs scripts/medialab/lib/summarize-probation.mjs; do
    cmp -s "$BASELINE/$f" "$CANDIDATE/$f" || blocked "baseline/candidate fingerprint code differs: $f"
  done
  note "VERIFIED baseline=$BASELINE package=$ver worker=$BASELINE_WORKER sha256=$(sha256sum "$BASELINE_WORKER" | cut -d' ' -f1)"
}

repro() { # $1 label, $2 worker, $3 tree containing that worker's matching Node library
  local tree=${3:?fingerprint library tree required}
  for mode in 0 1; do
    ( cd "$tree/scripts/medialab/repro" && MEDIASOUP_WORKER_BIN="$2" REPRO_SRTP=$mode REPRO_OVERLAP=1 REPRO_DELAY_MS=3000 REPRO_RUN_MS=5000 \
      DEBUG='mediasoup:WARN*' timeout 600 node probation-shared-seq.mjs 6 > "$OUT/repro-$1-srtp$mode.jsonl" 2> "$OUT/repro-$1-srtp$mode.err" ) || return $?
  done
  node "$CANDIDATE/scripts/medialab/lib/summarize-probation.mjs" "$OUT" "$1" "$2"
}

batch() { # $1 name, $2 scenarios, extra env in $3
  clean || blocked "lab not idle before $1: $(footprint)"
  [ "$(sha256sum "$WORKER_BIN" | cut -d' ' -f1)" = "$EXPECTED" ] || blocked "worker changed before $1"
  # Refuse stale evidence instead of accidentally accepting yesterday's report.
  [ ! -e "$OUT/$1/report.json" ] && [ ! -e "$OUT/$1.log" ] || blocked "batch $1 already exists; choose a fresh OUT"
  note "START $1 ($2) $3"
  local rc=0
  ( cd "$CANDIDATE" && env MEDIASOUP_WORKER_BIN="$WORKER_BIN" MN_MOTO_SERVER="$(command -v moto_server)" $3 \
      timeout 7000 node scripts/medialab/run.mjs --scenarios "$2" --out "$OUT/$1" --work "$OUT/$1-work" ) > "$OUT/$1.log" 2>&1 || rc=$?
  echo "exit=$rc" >> "$OUT/$1.log"
  note "END $1: $(grep -E '^summary|^exit=' "$OUT/$1.log" | tr '\n' ' ') after: $(footprint)"
  [ "$rc" -eq 0 ] || blocked "batch $1 returned exit=$rc; see $OUT/$1.log"
  # MEDIA-11 acceptance requires two independent 10-cycle batches, 15 s limit.
  # Pass the expected plan to the independent report validator, not from a
  # potentially modified report file.
  local gate_args=()
  [ "$2" = "media11" ] && gate_args=(10 15000 64 20000)
  node "$CANDIDATE/scripts/medialab/lib/check-acceptance.mjs" report "$OUT/$1/report.json" "$2" "${gate_args[@]}" > "$OUT/$1.gate.json" 2>&1 \
    || blocked "batch $1 report invalid: $(cat "$OUT/$1.gate.json")"
  clean || blocked "lab not idle after $1: $(footprint)"
}

verify_worker
[ "${1:-}" = "--verify-only" ] && { note "verify-only: done"; exit 0; }
[ -n "$BASELINE_WORKER" ] || blocked "BASELINE_WORKER (3.26.0 worker, negative control) not set"
verify_baseline
clean || blocked "lab not idle before fingerprints: $(footprint)"
for label in baseline candidate; do
  for mode in 0 1; do
    [ ! -e "$OUT/repro-$label-srtp$mode.jsonl" ] && [ ! -e "$OUT/repro-$label-srtp$mode.err" ] || blocked "fingerprint evidence already exists; choose a fresh OUT"
  done
done
baseline=$(repro baseline "$BASELINE_WORKER" "$BASELINE") || blocked "baseline reproducer failed; evidence incomplete"
cand=$(repro candidate "$WORKER_BIN" "$CANDIDATE") || blocked "candidate reproducer failed; evidence incomplete"
note "fingerprint baseline: $baseline"
note "fingerprint candidate: $cand"
printf '%s\n' "$baseline" > "$OUT/fingerprint-baseline.json"
printf '%s\n' "$cand" > "$OUT/fingerprint-candidate.json"
node "$CANDIDATE/scripts/medialab/lib/check-acceptance.mjs" fingerprints "$OUT/fingerprint-baseline.json" "$OUT/fingerprint-candidate.json" > "$OUT/fingerprint.gate.json" 2>&1 \
  || blocked "fingerprint gate failed: $(cat "$OUT/fingerprint.gate.json")"

batch m31-media11-r1 media11 "MEDIA11_CYCLES=10"
batch m31-media11-r2 media11 "MEDIA11_CYCLES=10"
for i in 1 2 3; do batch m31-impair-r$i impair ""; done
for i in 1 2 3 4 5 6; do o=transport-first; [ $((i % 2)) -eq 0 ] && o=producer-first; batch m31-imp04-r$i imp04diag "IMP04_SEQ=full IMP04_FRESH=1 IMP04_FRESH_ORDER=$o"; done
batch m31-matrix e2e,turn,multiuser,lifecycle,authz,netchange,failover ""
note "ACCEPTANCE BATCH GATES PASS (reports must still be reviewed; this is not production acceptance)"
