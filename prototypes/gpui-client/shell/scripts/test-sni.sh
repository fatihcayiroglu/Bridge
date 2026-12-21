#!/usr/bin/env bash
# Run the shell crate's D-Bus tray test against a private session bus (WSL/Linux, as root like cargo.sh):
#   bash shell/scripts/test-sni.sh
# The test is #[ignore]d in plain `cargo test` because it needs a session bus; here it runs for real.
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
export GPUI_WS=${GPUI_WS:-G5} CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-/mnt/d/bridge-build/gpui/target-shell}
exec dbus-run-session -- bash "$here/scripts/cargo.sh" test --locked --manifest-path shell/Cargo.toml --lib -- --ignored --exact tray::sni::tests::sni_serves_menu_badge_and_events_over_dbus
