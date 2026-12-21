#!/usr/bin/env bash
# Proves the interop checks are not vacuous: each tampering below MUST make
# the corresponding check fail. Works on copies; nothing in the repo changes.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/wsl-env.sh"
cd "$RUST_ROOT"
fail=0
expect_failure() {
  local label="$1"; local expected="$2"; shift 2
  if "$@" >"$SCRATCH/last-control.log" 2>&1; then
    echo "NEGATIVE CONTROL DID NOT FAIL: $label"; fail=1
  elif ! grep -m1 -F "$expected" "$SCRATCH/last-control.log"; then
    echo "NEGATIVE CONTROL FAILED UNEXPECTEDLY: $label"; tail -n 12 "$SCRATCH/last-control.log"; fail=1
  else
    echo "ok (failed as expected): $label"
  fi
}

OUT="${BRIDGE_RUST_INTEROP_OUT:-$CARGO_TARGET_DIR/rust-produced-records.json}"
test -s "$OUT" || { echo "run check.sh first"; exit 2; }
NODE_FLAGS=(--no-warnings --experimental-transform-types)
SCRATCH=$(mktemp -d)
trap 'rm -rf -- "$SCRATCH"' EXIT

# 1. Flip one ciphertext character of a Rust-written record: JS must refuse it.
"$BRIDGE_NODE" -e '
const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1]));
const ct=d.records[0].envelope.ct; d.records[0].envelope.ct=(ct[0]==="A"?"B":"A")+ct.slice(1);
fs.writeFileSync(process.argv[2], JSON.stringify(d));' "$OUT" "$SCRATCH/tampered.json"
expect_failure "JS rejects a tampered Rust record" "Error: Local-first record authentication failed" \
  "$BRIDGE_NODE" "${NODE_FLAGS[@]}" interop/verify-rust-output.mjs "$SCRATCH/tampered.json"

# 2. Move a Rust-written record to another record id (scope binding).
"$BRIDGE_NODE" -e '
const fs=require("fs"); const d=JSON.parse(fs.readFileSync(process.argv[1]));
const a=d.records[0], b=d.records[1]; [a.envelope,b.envelope]=[b.envelope,a.envelope];
fs.writeFileSync(process.argv[2], JSON.stringify(d));' "$OUT" "$SCRATCH/swapped.json"
expect_failure "JS rejects envelopes swapped between records" "Error: Local-first record authentication failed" \
  "$BRIDGE_NODE" "${NODE_FLAGS[@]}" interop/verify-rust-output.mjs "$SCRATCH/swapped.json"

# 3. Tamper one JS vector (expected ciphertext) in a scratch copy of the crate.
# Every workspace member must be present, or cargo cannot load the workspace
# (stem n's stable gate failed when bridge-net was added to a fixed list), so
# the member directories come from cargo metadata, relative to the workspace root.
mapfile -t MEMBERS < <(cargo metadata --locked --offline --no-deps --format-version 1 | "$BRIDGE_NODE" -e '
let s=""; process.stdin.on("data", d => s += d).on("end", () => {
  const path = require("path"); const m = JSON.parse(s);
  for (const p of m.packages) console.log(path.relative(m.workspace_root, path.dirname(p.manifest_path)));
});')
((${#MEMBERS[@]} > 0)) || { echo "no workspace members found"; exit 2; }
echo "scratch workspace members: ${MEMBERS[*]}"
(cd "$RUST_ROOT" && cp -r --parents Cargo.toml Cargo.lock interop "${MEMBERS[@]}" "$SCRATCH/")
TEST=(cargo test --locked --manifest-path "$SCRATCH/Cargo.toml" -p bridge-core --lib --all-features -- --exact)
"$BRIDGE_NODE" -e '
const fs=require("fs"); const p=process.argv[1]; const d=JSON.parse(fs.readFileSync(p));
const e=d.encrypt[1].envelope; e.ct=(e.ct[0]==="A"?"B":"A")+e.ct.slice(1); fs.writeFileSync(p, JSON.stringify(d));' "$SCRATCH/interop/vectors/crypto.json"
expect_failure "Rust rejects a tampered JS ciphertext vector" "test interop_tests::crypto_encrypt_vectors_match_web_crypto_bytes ... FAILED" \
  "${TEST[@]}" interop_tests::crypto_encrypt_vectors_match_web_crypto_bytes

# 4. Change one expected outbox decision (record count after a step).
"$BRIDGE_NODE" -e '
const fs=require("fs"); const p=process.argv[1]; const d=JSON.parse(fs.readFileSync(p));
d.scenario[8].records=[]; fs.writeFileSync(p, JSON.stringify(d));' "$SCRATCH/interop/vectors/outbox.json"
expect_failure "Rust rejects a tampered outbox scenario" "test interop_tests::outbox_scenario_matches_js_records_byte_for_byte ... FAILED" \
  "${TEST[@]}" interop_tests::outbox_scenario_matches_js_records_byte_for_byte

# 5–6. Corrupt the expected result of copy-verify-delete or tombstone replay.
"$BRIDGE_NODE" -e '
const fs=require("fs"); const [drafts, history]=process.argv.slice(1);
const draft=JSON.parse(fs.readFileSync(drafts));
draft.scenario.find(s=>s.result?.result?.status==="migrated").result.legacyAfter={text:"plaintext survived"};
fs.writeFileSync(drafts, JSON.stringify(draft));
const cache=JSON.parse(fs.readFileSync(history));
cache.scenario.find(s=>s.op==="tombstone").result.tombstones=[];
fs.writeFileSync(history, JSON.stringify(cache));' "$SCRATCH/interop/vectors/drafts.json" "$SCRATCH/interop/vectors/history.json"
expect_failure "Rust rejects a tampered draft migration outcome" "test interop_tests::draft_scenario_matches_js_records_byte_for_byte ... FAILED" \
  "${TEST[@]}" interop_tests::draft_scenario_matches_js_records_byte_for_byte
expect_failure "Rust rejects a tampered history tombstone outcome" "test interop_tests::history_scenario_matches_js_records_byte_for_byte ... FAILED" \
  "${TEST[@]}" interop_tests::history_scenario_matches_js_records_byte_for_byte

# 7. A changed expected ranking must fail the production-JS parity check.
"$BRIDGE_NODE" -e '
const fs=require("fs"); const p=process.argv[1]; const d=JSON.parse(fs.readFileSync(p));
d.searchCases.find(row=>row.label==="ranking").expected.hits.reverse();
fs.writeFileSync(p, JSON.stringify(d));' "$SCRATCH/interop/vectors/local-search.json"
expect_failure "Rust rejects a tampered local-search ranking" "test interop_tests::local_search_matches_production_js ... FAILED" \
  "${TEST[@]}" interop_tests::local_search_matches_production_js

if [ "$fail" -ne 0 ]; then echo "NEGATIVE CONTROLS FAILED"; exit 1; fi
echo "== all negative controls failed as expected"
