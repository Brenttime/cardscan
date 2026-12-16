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
  A owns geometry/sampling, C owns the wiring. The lab recognizer patches
  the ONNX graph with a TopK node and compacts the output to the batch's
  winning-class alphabet, so the host passes that exact alphabet to
  `identity_decode` per call; the engine validates the charset against the
  model output and never decodes against a stale dictionary.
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
skipped and reported, engine failures surfaced honestly, and the compacted
alphabet snapshot carried on every decode.

Result of the matrix run on Brain (served build, rustc 1.99.1, second build
slot): all six subtests pass. The rust cell ran the real chain on
`dec15.jpg` — trace shows `locate` → `plan` → `sample` → `decode` (6 strips
for the paper region) → `resolve`, with `recJs` carrying the JS ONNX
inference, and `keys.issued == keys.applied`, `stale == 0`, `mismatch == 0`.
The decisions were honest `miss`es with B's own reasons: the paper region's
title read "was only named by a confusion fold" (folded OCR cannot prove),
and the inset/stack regions "carry no provable footer" (only light paper
proves). No false positives: nothing was accepted that B did not prove, and
the tray stayed empty for the rust cell while the baseline cell served its
normal JS rows. Rollback (switches cleared, reload) returns the untouched
JS baseline with no engine trace.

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
- On photographed cards whose title OCR is only recoverable through a
  confusion fold, the v1 Rust scene reports an honest `miss` where the JS
  baseline picker accepts via its set-code + collector-number path. This is
  B's proof semantics, not a wiring gap: a folded name is never proof.
