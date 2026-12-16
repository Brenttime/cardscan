# Engine integration (C lane): linking the Rust engines into the scan path

Status: implemented on `swarm/integrated-r1` as the C2/C3 corrective pass.

## What is linked

`rust/bridge` now depends on both engine crates and dispatches to them over
the frozen v1 wasm boundary:

- `cardscan-vision` (lane A, read-only): scalar-first region detection
  (`locate`) and strip sampling (`sample`). The bridge copies the frame once
  per locate so the strips sampled are exactly the frame that was located;
  strips are released by the next locate / `release_strips` / `reset`.
- `cardscan-identity` (lane B, read-only, `default-features = false`):
  catalog `Catalog::parse` over a tab-separated dump the host builds from
  the same parsed client index the JS baseline uses
  (`frontend/src/engine/host/catalogDump.mjs`), per-region strip planning
  (`identity_plan`), CTC decode of recognizer output (`identity_decode`)
  and the conservative printing proof (`identity_resolve`). No `index-io`:
  the wasm build never touches a filesystem; the host hands the catalog text
  over explicitly.

The ABI (`abi_json`) advertises `engines: ["vision", "identity"]`; the host
handshake hard-stops on a version mismatch or a missing export — a stale or
partial bundle is `unsupported`, never a silent downgrade.

## How it runs

- Default control path is unchanged: `js/js/cpu`. The Rust engines are opt-in
  per role through `localStorage` (`scan.engine.vision`,
  `scan.engine.identity`, `scan.engine.provider`), read by
  `frontend/src/engine/host/switches.mjs` and sent with the worker load.
- When both roles select `rust`, the worker loads the bridge glue from
  `/engine/cardscan_bridge.js` (wasm-bindgen `web` target, copied into
  `app/engine/` by `build.sh`) and serves reads through
  `frontend/src/engine/host/rustScene.mjs`: vision `locate` → track assign →
  orientation/layout (JS) → identity `plan` → vision `sample` → strip RGB →
  the validated JS ONNX recognizer → identity `decode` → identity `resolve`.
- The recognizer stays the JS ONNX path by design: B owns decoding/proof,
  A owns geometry/sampling, C owns the wiring.
- Every engine answer must echo the outstanding key (epoch, frame, region,
  track, generation, attempt); a mismatch is an error, a dead epoch reports
  staleness. A lifecycle reset advances the epoch before cancelling.
- A rust request that cannot be served (glue missing, handshake stale,
  mixed-role selection) is recorded in the read trace with the reason —
  a fallback is never counted as the requested engine, and in the opt-in
  matrix browser test a silent JS fallback is a failure.

## Evidence

`tests/system/optin.browser.cjs` drives the served build against the
Brain-saved fixture (`~/scrybox-ci/lean10/dec15.jpg`) through a mocked
camera across the matrix baseline / rust / mixed-v / mixed-i / rollback and
writes `SCANCAN_EVIDENCE` (default
`~/scrybox-ci/cardscan-swarm-r1/c/evidence/optin-evidence.json`) with the
engine trace of each cell: which Rust methods actually ran
(`methods.locate/plan/sample/decode/resolve/recJs`), the decisions with their
kinds, and the key ledger (issued/applied/stale/mismatch).

`tests/system/rust-scene.test.mjs` pins the host-side orchestration with a
scripted bridge: key echo required, staleness reported, invalid strips
skipped and reported, engine failures surfaced honestly.

## Known gaps (honest list)

- The v1 Rust scene proves only what lane B can prove: paper-layout cards
  with a full 6-strip proof. Title-only evidence is a `retry`, never a
  picker and never an accepted result; the JS baseline picker is untouched.
- Mixed-role runs (one role rust, one js) fall back to the JS baseline with a
  recorded reason: the v1 scene is all-or-nothing per read.
- `rust/identity` has no catalog-dump generator of its own; the host builds
  the dump from the client index snapshot. A dump-generation parity test
  between the JS index and a Rust-parsed dump runs in the lab harness only
  when the snapshot is present.
- Scalar-first: no SIMD feature flags are wired through the bridge yet
  (lane A owns the SIMD decision; the bridge calls the scalar entry points).
