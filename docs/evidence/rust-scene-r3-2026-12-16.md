# Rust scene integration, R3 (C lane) — evidence and remaining gaps

Run host: `brenttime@192.168.4.55`, worktree `~/scrybox-ci/cardscan-swarm-r1/c`,
image `cardscan-swarm:rust-r1`, lab served at `127.0.0.1:18572`.
WASM rebuilt from `swarm/integrated-r3` + A's corrected detector `be790ed`
(`rust/wasm/pkg/cardscan_bridge_bg.wasm`, 566,797 B), frontend rebuilt with
`npm run build` + `bash build.sh` (both exit 0).

Raw browser evidence: `~/evidence-parity-r3-final.json` on the CI host
(run log `/tmp/parity-r3-final.log`). Baseline before this lane's changes:
`~/evidence-parity-r3-base.json`, `docs/evidence/rust-parity-2026-12-16.json`.

## What was broken and what the scene does now

| # | Defect (introduced by `6465129`) | Fix | Evidence |
|---|---|---|---|
| 1 | The scheduler `break`ed after the first region it examined, so 2 of 3 cards were never attempted, never traced, never retried (`rustScene.mjs` old line 458). | Every due region in the scheduler's fair order is examined in one pass, bounded by a job count (8) and a wall-clock budget (5 s) instead of an unconditional break. | `pass: {examined, skipped, ocrCalls}` and a journal entry per region: `located 3, scheduled 3, examined 2, skipped 1` on `final`. |
| 2 | A region the engine refused discarded the whole read, so one bad card emptied the tray. | Regions are independent: a refusal is that region's failure, the regions beside it still produce rows, and the pass reports `failures[]` (and `ok:false` only when it proved nothing at all). | `tests/system/rust-scene.test.mjs`: "a region the engine refuses costs its own row, not the scene" — rows `[1,3]`, failure named for region 2. |
| 3 | A strip that decoded to nothing was handed to `identity_resolve`, so the engine rejected the whole region (`invalid_input:evidence: a strip that decoded to nothing is not evidence`). | A band the recognizer read as nothing is not evidence (B's own definition, `rust/identity/src/proof.rs:186-192`); it is left out of the evidence and the drop is journalled (`discarded[]`), so a proof that needs that band comes back asking for it. | test "a band that decoded to nothing is dropped from the evidence, not sent"; dec15 region 1 now resolves to `retry` ("the required bands were not all read") instead of an engine refusal. |
| 4 | Every strip was recognized in its own invocation: 6 strips, one full-width ONNX call per card. | Strips of the whole pass are copied out first (the bridge retains only the last sample), read in region-aligned chunks of at most 24 strips, then each region is decoded and proved on its own. | `methods.recJs: {calls: 1, strips: 12, ms: 511.85}` on `final` — one invocation for two cards where the baseline made one per card. |
| 5 | A refusal was journalled without its reads, and an idle pass overwrote the trace of the pass that did the work. | Refusals carry the raw bands; the trace kept is the last pass that examined a region. | `jobs[].reads` with text, confidence, visibility and band id in the evidence dump. |
| 6 | The raw reads could not be compared with the baseline band for band. | Every read reports its band id, the engine's role for that band, and the control's role for the same band. | `jobs[].reads[].{stripId,kind,role}` — e.g. `1:footer:4 kind=collector role=set`. |

Latency of one pass, measured in the browser (`evidence-parity-r3-final.json`):

| frame | locate | plan ×n | sample ×n | decode ×n | resolve ×n | recognizer | pass total |
|---|---|---|---|---|---|---|---|
| dec15 | 14.59 ms | 0.20 ms ×1 | 8.88 ms ×1 | 0.16 ms ×6 | 0.09 ms ×1 | 285.98 ms (6 strips) | 341 ms |
| multi | 14.63 ms | 0.19 ms ×1 | 8.88 ms ×1 | 0.12 ms ×6 | 1.72 ms ×1 | 315.56 ms (6 strips) | 371 ms |
| final | 13.74 ms | 0.45 ms ×2 | 20.66 ms ×2 | 0.25 ms ×12 | 2.50 ms ×2 | 511.85 ms (12 strips) | 581 ms |

Pixel travel per pass: one frame in (14,745,600 B) and each strip's RGB out
once (238,464 B for one card, 548,640 B for two) — `copies` in the trace.

Repeated catalog work: none found in the hot path. `identity_load` and the
catalog dump are built once per worker (`clientScanWorker.js:103,190`);
`identity_resolve`, which is the only call that scans the catalog, costs
0.09-2.5 ms per region above. Startup does parse the same index more than
once (`clientScanWorker.js:103` for the Rust dump, `:108` `loadCatalog` for
the JS catalog); that is once per worker, not per read, and is left alone
because `loadCatalog` is outside this lane's scope.

## Tray parity, honestly

`node --test tests/system/parity.browser.cjs` — **4 failures, 0 passes** on
all three frames. No test was suppressed, no expectation relaxed, no JS
result substituted: `trace.mode` is `rust`, `keys.mismatch = 0`,
`keys.stale = 0`, and every engine method ran.

| frame | control rows | candidate rows |
|---|---|---|
| dec15 | Ashnod's Altar (18 printings, choice), Demonic Consultation (SLC · #4, proved), FIELD OF THE DEAD (7 printings, choice) | ashnod s altar (18 printings, choice) |
| multi | same three | ashnod s altar (18 printings, choice) |
| final | same three | demonic consultation (5 printings, choice), ashnod s altar (18 printings, choice) |

Compared with the baseline in `docs/evidence/rust-parity-2026-12-16.json`
(dec15: no engine trace at all; multi and final: one row), the candidate now
traces every pass, examines every region the scheduler puts forward, and
rendered two rows on `final`. It still does not prove Demonic Consultation.

## Remaining gaps — all outside this lane

1. **Footer band roles are inverted in the engine** (B). `rust/identity/src/layout.rs:138-162`
   emits `BAND_FOOTER_A, B, C, D` and documents A/B as "the set code column"
   and C/D as "the collector number column". The control samples the same four
   rects (`frontend/src/scanlab/regionRead.mjs:193-198`) and reads slots 0,1 as
   the collector number and 2,3 as the set code (`frontend/src/scanlab/recovery.mjs:10-14`:
   `const [a,b,n,m,s,t] = reads`, `n` must be `^\d{4}$`, `s`/`t` must match
   `^([A-Z][A-Z0-9]{2})[· •★]?EN$`). The two are opposite. Until B's correction
   lands, a card's own footer can never name a printing, which is why every
   region ends in `retry` or `choice` and never in `exact`.
2. **Two reference frames cannot be carried in one plan request** (bridge/identity).
   For an inset, the control reads the title from the inset quad and the footer
   from the card's own rim (`frontend/src/scanlab/regionRead.mjs:112-141,225-232`:
   "Restore the black rim for the footer; title still uses the inset"). The plan
   contract carries one quad per region (`rust/bridge/src/engine.rs:124-125,344`),
   so the host must pick one. It sends the quad the control titles from, and the
   inset footer bands therefore land inside the text box: on `final` region 3 the
   footer bands read `Ahnd`, `Ahno`, `d. to Tawnos`, `d, to Tawnos` — title and
   rules text, not a footer line. Either the plan must carry a per-band quad
   (the sampler already honours `request.quad`) or the host must be given a rule.
3. **The layout the host fits is not the layout the control proves from** (A).
   A's locator reports `layout: standard` for all three regions of all three
   frames, while `orient()` — the control's own function, fed A's corners —
   classifies two regions as `stack` and one as `inset`, and the control proves
   a card from a `paper` region on the same frame. The corner order is faithful
   (`rust/vision/src/regions.rs:471-497` mirrors `regions.mjs::select`), so the
   divergence is in the fitted geometry, not the host's use of it. With no
   `paper` region the six-band proof is unreachable, so gap 1 cannot even be
   exercised end to end yet.
4. **A picker's label is the normalized read, not the printed title** (B).
   `identity_resolve` returns `choice.title` as the normalized title
   (`ashnod s altar`, `demonic consultation`) while the raw title bands read
   `Ashnod's Altar` at 0.97-0.99 confidence. The tray therefore labels a picker
   with text the control never shows. The host now reports the raw read beside
   it (`title_read`, and `jobs[].reads`), and does not relabel the engine's
   answer itself.
5. **The scheduler still starves a region while another rests.** Each pass
   examines what is due; a region that rests (5 s after a picker, 1.5 s after a
   retry) is journalled as `skipped`, so the gap is visible, but a frame whose
   regions all rest produces a pass with no rows. That is the intended contract
   for an idle frame, and it is why the parity harness must read the tray after
   the loop goes quiet rather than after the first row.

## Opt-in matrix

`node --test tests/system/optin.browser.cjs` on the served build: **6 passes,
0 failures** (`~/evidence-optin-r3b.json`). It had been failing on
`decision kind must be honest: choice`: the suite was written before the
engine could answer with a picker, so `choice` was not in its allowed list.
The list now names every decision shape the contract has, and the suite is
stricter than before: a decision may only claim `proof` when it is `exact`, and
a picker must name candidates and carry no printing.

## Coverage the gate does not have

`tests/system/parity.browser.cjs` scores the auto loop (the shutter, then the
tray once it goes quiet) for the control and the candidate. No suite scores a
still / single-press capture against the control, which is the other half of
`requireStill` in `clientScan.js:249,303` — a Single-mode cell would need a
capture-mode toggle in the lab and would roughly double the suite's runtime
(two cells per frame, 40-90 s each). That cell is not written here rather than
written unverified.

## Not done, and why

- No edit to `rust/identity`, `rust/vision`, the Axum host or any other lane's
  adapter; the band-role inversion, the per-band quad and the geometry
  divergence above are theirs.
- No test weakened or skipped, no JS result served silently: the mixed-role
  guard in `clientScanWorker.js` is untouched, and `probeSingle` still routes a
  lone unproven region through the host's own single-card probe exactly as
  before.
