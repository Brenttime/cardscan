#!/usr/bin/env bash
# Reproducible wasm build for cardscan-bridge (C lane, plan §3/§7).
#
# Builds the wasm32 release module and regenerates the JS glue with the
# wasm-bindgen CLI whose version MUST match the `wasm-bindgen` crate pinned in
# Cargo.lock (0.2.130). Run inside cardscan-swarm:rust-r1 with the repo mounted
# at /work. The CLI is installed once into rust/.tools so it persists.
#
#   docker run --rm -v <repo>:/work -w /work/rust \
#     -e CARGO_TARGET_DIR=/work/rust/target-c cardscan-swarm:rust-r1 \
#     bash /work/rust/wasm/build.sh
#
# Output: rust/wasm/pkg/cardscan_bridge.js (ES module, `web` target: loads
# cardscan_bridge_bg.wasm relative to import.meta.url, so the host can
# dynamically import it straight from the served bundle) plus the .wasm and
# .d.ts.
set -euo pipefail

RUST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$RUST_DIR/target-c}"
WASM_BINDGEN="${WASM_BINDGEN:-$RUST_DIR/.tools/bin/wasm-bindgen}"
PKG_DIR="$RUST_DIR/wasm/pkg"

if [[ ! -x "$WASM_BINDGEN" ]]; then
  echo "wasm-bindgen CLI not found at $WASM_BINDGEN" >&2
  echo "Install it once: cargo install wasm-bindgen-cli --version 0.2.130 --locked --root $RUST_DIR/.tools" >&2
  exit 1
fi

echo "==> building wasm32 release (cardscan-bridge)"
cargo build --manifest-path "$RUST_DIR/Cargo.toml" --locked --release \
  --target wasm32-unknown-unknown -p cardscan-bridge

WASM="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/cardscan_bridge.wasm"
[[ -f "$WASM" ]] || { echo "missing wasm artifact: $WASM" >&2; exit 1; }

echo "==> generating bindings into $PKG_DIR"
mkdir -p "$PKG_DIR"
"$WASM_BINDGEN" "$WASM" --target web --out-dir "$PKG_DIR"

echo "==> done"
ls -la "$PKG_DIR"
