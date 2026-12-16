# Rust scene geometry and picker parity, R4 (C lane) — evidence and outcomes

Run host `brenttime@192.168.4.55`, worktree `~/scrybox-ci/cardscan-swarm-r1/c`,
image `cardscan-swarm:rust-r1`, lab served at `127.0.0.1:18572`, slot 2.
Branch `swarm/integrated-r4` @ `182f76b` (merge `f6fb41c` = C's R3 + B's
`91d586e`). WASM rebuilt from this tree in the pinned image with
`rust/wasm/build.sh` (exit 0): `rust/wasm/pkg/cardscan_bridge_bg.wasm`
566,779 B, md5 `b5534f42fec3abefd4cadfa9b9b907e1`, copied to `app/engine/` by
`bash build.sh`; frontend rebuilt with `npm run build` (exit 0).

Raw evidence, copied into this tree as `docs/evidence/r4-*.json`:
`r4-single-r4-merged.json` (Single + Auto against the merged WASM, run log
`/tmp/r4-single2.log`), `r4-single-r4.json` (the same suite against the stale
WASM — kept because it is where defect 3 was found), `r4-optin-r4.json` (opt-in
matrix, `/tmp/r4-matrix.log`), `r4-parity-r4.json` (control-vs-candidate
differential with this lane's host) and `r4-parity-r3host-mergedwasm.json` (the
same differential with this lane's host reverted to `f6fb41c`).

## Defects found and fixed

| # | Defect | Fix | Evidence |
|---|---|---|---|
| 1 | Every band of a region was cut from one quad. The plan emits six bands and one `region.quad` (`rust/bridge/src/engine.rs::plan`), so an inset's footer bands were sampled inside the fitted text box — which is how rules text gets read as a footer line — and a rail's title bands were crops of a rail that cannot hold upright letters. | `prepare` fits orientation **once** per region, keeps the region's two geometries apart (`quads.title` = the fitted inset, else the oriented card; `quads.card` = the oriented card) and assigns each planned band the quad the control would sample it from (`regionRead.mjs` `readRegion`). | `single-r4-merged.json`, region 2 (`inset`, rot 90): `quads.title [[1825,1246],[1829,936],[2254,945],[2250,1254]]` vs `quads.card [[1810,1263],[1814,919],[2285,928],[2281,1272]]`, and its two title reads carry `quadSource: inset` while all four footer reads carry `quadSource: card`. |
| 2 | A stacked rail's title bands were band crops. The control composes them with `findStack`/`reflow` because a rail's letters are upright inside a column, not inside a horizontal band. | The two title bands of a `stack` region are composed from the rail's own pixels with the control's own `reflow(stack, 1)` / `reflow(stack, 2)`, never sent to the sampler, and journalled `source: rail-reflow`, `quadSource: rail`, with **no** visibility fraction (the sampler never cut them, so the engine is told the field is absent). | region 0 (`stack`): `strips {planned: 6, sampled: 4, valid: 4, decoded: 6}`, `title:0 'FIELD OF THE DEAD' 0.962` and `title:1 'FIELD OF THE DEAD' 0.983` composed from the rail; the engine returned `choice` with 7 candidates. |
| 3 | The scene handed the sampler a field the ABI does not take. The host's own account of a band (the control's role) travelled inside the sample request; `SampleReqJson` is `deny_unknown_fields`, so the whole call was `invalid_input` and **every** region of the frame was refused. | The sample request carries the ABI's seven fields and nothing else. The test fakes now reject any other field, which is what a lenient fake hid. | `r4-single-r4.json` (before): three regions, `outcome: error`, `reason: rust sample failed: invalid_input:sample input: unknown field 'controlRole' ...`, `decode: 0`, `resolve: 0`. `r4-single-r4-merged.json` (after): `decode: 18`, `resolve: 3`, `keys {issued: 3, applied: 3}`. |
| 4 | The picker was labelled with the engine's normalized title. A `choice` row showed the string the proof was checked against as though it were a card's name. | The label is the title the camera read, and only when every title band read the same text, `normName(read)` equals the engine's title, and the catalog holds that title with 2+ printings. Otherwise the row carries `title_read` and `title_label: null` and says nothing it did not read. `scanlab/printing.mjs` names a row from the candidate's name or `title_read`, never from `r.title`. | `fastScan`/`PrintingSheet` fall back to `fastscan.nameUnavailable`; `printing.test.mjs` "a picker row is named by the camera read, never by a normalized title"; the served tray on `dec15` shows `FIELD OF THE DEAD / 7 printings`, the camera's spelling, for the engine's `title: field of the dead`. |
| 5 | Nothing covered a still capture. The opt-in matrix drives the Auto loop; the operator's Single/shutter press — one pass, no loop — was untested end to end. | `tests/system/single.browser.cjs`: the dock switched to Single, one shutter press, then the same fixture in Auto. Both cells demand the engine trace, check the capture mode, the accounting of every band and the shutter's own state. | `r4-single-r4-merged.json`: `single` pass `capture: single, examined: 3`, shutter `Scan` afterwards and the same `frameId` 8 s later; `auto` pass `capture: auto`, two of three regions resting, shutter `Start auto scanning` after the stop press. 3/3 subtests pass. |

## Per-region raw read differential (frame `dec15`, Single pass, merged WASM)

`docs/evidence/r4-single-r4-merged.json`. Engine role = `reads[].kind`; control role =
`reads[].role` (the control's own band order, `null` where `regionRead.mjs`
samples no such band); `source` says whose pixels were cut.

| region | layout | bands | engine role / control role per band | raw reads | decision |
|---|---|---|---|---|---|
| 0 | `stack` (sleeve rail) | 6 planned, 4 sampled | title `title`/`title` ×2, footer `set`,`set`,`collector`,`collector` / `null` ×4 | `FIELD OF THE DEAD` 0.962, `FIELD OF THE DEAD` 0.983 (rail reflow); `ONLE` 0.32, `SNELE` 0.32, `MRTE` 0.18, `MRCEEe` 0.25 | `choice`, 7 candidates, no proof |
| 1 | `paper` (light paper) | 6 planned, 6 sampled | title `title`/`title` ×2, footer `collector`,`collector`,`set`,`set` / **`collector`,`collector`,`set`,`set`** | `Denronte Consultation` 0.899, `Denrente Consultation` 0.920, `0004` 0.980, `0004` 0.989, `SLCEN` 0.932, `SLC·EN` 0.913 | `miss`: "a title read was only named by a confusion fold" |
| 2 | `inset` (rot 90) | 6 planned, 6 sampled | title `title`/`title` ×2 (inset quad), footer `set`,`set`,`collector`,`collector` / `null` ×4 | `Ashnod's Altar` 0.982, `Ashnod's Altar` 0.995 (inset), `10160` 0.45, `M0144` 0.49, `''` 0, `''` 0 | `retry`: "the required bands were not all read" |

* Region 1 is the parity case that matters: on light paper the engine's four
  footer roles and the control's own are the same four roles in the same order,
  band for band (`collector, collector, set, set`). Before the WASM rebuild they
  were `set, set, collector, collector` — see "A stale WASM" below.
* Region 2's two blank collector bands are named in `discarded[]` with their
  band ids and stay in the trace; the plan is not rewritten to look whole, and
  the engine asks for the bands it is missing rather than judging a blank as a
  reading.
* Region 0's footers are read and reported even though the control samples no
  footer for a rail; their control role is `null`, not a guess.
* The Auto pass over the same fixture examined 1 region (the other two were
  resting), issued 1 key and applied it: no band was re-read to make the trace
  look busier.

## A stale WASM, found by this differential

The first run of the new suite (`docs/evidence/r4-single-r4.json`) proved the geometry
fixes were live — three layouts fitted (`stack`, `paper`, `inset`) and two
distinct quads for the inset — but every region came back
`invalid_input ... unknown field 'controlRole'`. After that fix, the same run
showed the `paper` region's footer roles as `set, set, collector, collector`
while `rust/identity/src/layout.rs::footer_role` (and the control's
`resolve(ix, reads)`, which destructures `[a, b, n, m, s, t]`) say
`collector, collector, set, set`. The deployed `app/engine/cardscan_bridge_bg.wasm`
(566,797 B, built 03:20) predated B's merged layout roles; the tree on the CI
host already matched this branch (`md5sum` of `layout.rs`, `proof.rs` and
`engine.rs` identical locally and on the host). Rebuilding in the pinned image
produced the 566,779 B module above, and the same frame then reported exact
role parity on the paper region. **No source outside this lane was changed and
no WASM is committed**: `rust/wasm/pkg/` is a build artifact, `build.sh` copies
it into `app/`.

## Test outcomes (actual)

| suite | result |
|---|---|
| `tests/system/rust-scene.test.mjs` (local + CI host) | 23/23 pass — 18 carried over (adapted for per-band roles and the unavailable journal) plus 5 new: per-treatment quads, rail reflow, unavailable bands, capture mode, picker labelling |
| `frontend/src/scanlab/printing.test.mjs` | 6/6 pass — including the new naming rule |
| `tests/system/engine-host.test.mjs`, `timeline.test.mjs` | 28 + 3 pass, unchanged |
| `tests/system/single.browser.cjs` (new, served build) | 3/3 pass (parent + `single` + `auto`), 212 s |
| `tests/system/optin.browser.cjs` (served build, R4 host + merged WASM) | 6/6 pass |
| `tests/system/parity.browser.cjs` (control vs candidate) | **fails** on `dec15` and `final`: the control proves `Demonic Consultation slc #4`, the candidate does not. Not caused by this lane — see "The parity gate and where the loss comes from" |

Five new scene cases and the two browser cells exist because the previous
suite's fake bridge accepted a sample request the real bridge rejects; every
fake now guards the ABI's field set, so the same class of leak fails a unit
test instead of a browser run.

## The parity gate and where the loss comes from

`tests/system/parity.browser.cjs` scores the candidate against the control on
the same saved frames and fails when the control proved a printing the
candidate no longer offers. Actual outcome on this branch, served build,
merged WASM, `dec15` and `final`:

```
not ok - dec15: lost proven ID "Demonic Consultation" slc #4 - the candidate no
         longer proves it (rows: [{"title":"FIELD OF THE DEAD","choice":true}])
not ok - final: same
```

The same suite was run with **this lane's host reverted** to `f6fb41c`'s
`rustScene.mjs` and the same merged WASM, and it fails identically:

```
not ok - dec15: lost proven ID "Demonic Consultation" slc #4 (rows:
         [{"title":"ashnod s altar","choice":true}])
```

So the lost proof is the merged engine's, not the host's. Two things this
differential does show about the host, both of them the point of R4:

* With the R3 host the picker row is labelled `ashnod s altar` - the engine's
  normalized title presented as a card's name, the defect this lane removed.
  With the R4 host the same kind of row is labelled with the camera's own read.
* The candidate offers a picker row where the control proves an exact printing,
  and the region that would have proved it (`paper`) now reports the reason:
  its two title bands read `Denronte Consultation` and `Denrente Consultation`,
  which B's proof refuses because the name is only reachable through a
  confusion fold. The control's own bands for that region read a name it can
  prove.

### A band-table divergence to hand to the identity lane

`scanlab/regionRead.mjs` samples a **paper** region's title from the control's
`header` bands `[0.02, 0.76, 0.035, 0.091]` and `[0.2, 0.72, 0.04, 0.097]`, and
every other layout from `full` (`[0.038, 0.76, 0.036, 0.092]` and
`[0.005, 0.81, 0.028, 0.098]`). `rust/identity/src/layout.rs::title_bands`
does the opposite: `BAND_HEADER_*` for `Stack`, `BAND_TITLE_*` (the control's
`full` numbers, exactly) for `Paper | Standard | Inset`. On `dec15` that is the
region whose title the control proves and the candidate reads as
`Denronte Consultation`. This is the engine's band table, not the host's; the
host is not adjusted around it and no engine file was touched here.

## What is still open

* `parity.browser.cjs` stays red on this fixture set until the engine's paper
  title bands and proof path match the control's reads. That is the identity
  lane's, and it is reported rather than worked around: no fallback, no
  clamping, no host-side substitution.
* The stack region's four footer bands are sampled and journalled although the
  control samples no footer for a rail. They are reported with a null control
  role; whether the engine should plan them at all for `stack` is B's call.
