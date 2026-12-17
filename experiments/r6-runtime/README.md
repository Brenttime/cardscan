# R6 · four-card runtime

Base `5337b4a`, bridge contract v1. No asset or proof-policy changes. The
opt-in Rust pair uses the existing CPU/WASM recognizer. The JS control,
mixed-role fallback and single-card path use its original invocation sizes.

* The Rust scene needs neither Cornelius nor a second decoded JS index. Keep
  the compressed snapshot until picker expansion or a JS probe needs the JS
  index. A probe also pays for the detector then, not at scene startup. Share
  concurrent loads and allow a failed load to retry. A bridge fallback still
  loads and warms JS. `cornBytes` describes detector bytes **at ready**.
* Don't await browser memory attribution during worker startup. Use external
  browser process-tree PSS, not an unavailable worker breakdown or JS heap.
* Slice the four-thread TopK scene input along the independent batch axis.
  A slice borrows the original padded rows until `cpuSession.run` consumes its
  wrapper. Keep 4–7 rows per slice for larger batches, never a 1–3 row tail;
  tiny matrix shapes can change float32 results. Join every time step before
  compacting the alphabet. On this replay the two logical invocations (24 +
  12 strips) are **nine** physical ORT runs. No changes to grouping, width,
  strips, model, decoding, proof, priority or time budgets in the host.

## Reproduce on the isolated compute host

Use the provisioned dependencies, browser, snapshot and linked WASM. Keep the
fixture and all evidence (including digests) private, outside source control.
Set `SCANCAN_FIXTURE` to the full JPEG path and `out` to a new private scratch
directory. Run from the checkout root. Build and serve each revision in turn;
use the R6 test scripts against both builds. Do not overlap measurements.

```sh
sha256sum -c SHA256SUMS
bash build.sh
SCANLAB_PORT=18686 .venv/bin/python server.py  # separate shell
export SCANCAN_ORIGIN=http://127.0.0.1:18686 SCANCAN_FIXTURE
export SCAN_REC=$(realpath snapshot/PP*.onnx)
export SCANCAN_REFERENCE="$out/base.json"
export SCANCAN_EXPECT='{"cards":[{"title":"demonic consultation","set":"slc","num":"4"},{"title":"samut hazoret s champion","set":"fra","num":"251"}]}'

# Base only: save the unmodified R5 trace; check the external-request failure below.
SCANCAN_EVIDENCE="$SCANCAN_REFERENCE" node --test tests/system/r5-optics.browser.cjs
SCAN_RUNS=3 SCANCAN_RECORD_DIGESTS="$out/ref-digests.json" node --test tests/system/r6-runtime.browser.cjs

# Base and candidate, with a distinct $label. Only run the PSS command for
# the additional 63afaeb reference (set SCANCAN_ORIGIN to port 18688).
for i in 1 2 3; do
  SCAN_RUNS=3 SCANCAN_DIGESTS="$out/ref-digests.json" node --test tests/system/r6-runtime.browser.cjs || break
done
SCANCAN_EVIDENCE="$out/$label-pss.json" node experiments/r6-runtime/pss.cjs
SCANCAN_EVIDENCE="$out/$label-optics.json" node --test tests/system/r5-optics.browser.cjs

# Candidate checks
bash test.sh
node --test tests/system/{rust-scene,r5-scheduling,engine-host,camera-rail,r6-runtime}.test.mjs
node --test tests/system/r6-runtime-assets.browser.cjs
SCANCAN_EVIDENCE="$out/optin.json" node --test tests/system/optin.browser.cjs
node experiments/r6-runtime/shapes.mjs 4
for rows in 4 6 12 24; do node experiments/r6-runtime/ort.mjs 4 "$rows" 442 1 0 0; done
```

`shapes.mjs` compares every winning class and float32 probability against
unsplit, folded, four-thread inference over 53 synthetic shapes. Zero tolerance.
Four threads passed. A six-thread folded trial differed on 12 shapes; rejected
regardless of its better single-replay timing. `ort.mjs` takes threads, row
limit, width, fold, CPU arena and memory-pattern flags. With 36 synthetic rows
of width 442, four threads, folding on and both memory options off, process
max RSS was 564,144 KiB at 24 rows vs 388,836 at four. Enabling both at four
raised this to 408,064 KiB with no consistent speed benefit. Leave the ORT
defaults alone. These are Node diagnostics, **not** browser memory or latency.

## Measurement boundaries

Linux Ryzen 5 2600, headless Chromium (Playwright 1.63.0), Node v20.19.2,
ORT Web 1.27.0, four threads, CPU WASM. Bridge WASM SHA-256
`4029d3d2c57c48fb7ffb5e20caa12a7e617e9b797334ae3862ffcef805a9ddec`.
Snapshot hashes are in the repository's `SHA256SUMS`.

Single: three fresh browsers, each with first capture and two more after tray
clear. Ready = navigation to enabled shutter. Scene = shutter click to all four
non-pending tray names and metadata plus two animation frames (paint proxy),
not engine completion, first proof, art download or time to manual selection.
This is the same stationary camera replay, not nine independent photographs.
Warm passes can reuse existing location work; all 36 strips are still read.
Report median / nearest-rank p95 / max in ms. With this small n, p95 = max.

Auto memory: `pss.cjs` runs R5 unchanged. Camera-only browser at 4 s, new
scanner browser warm at ready + 2 s, peak sampled every ~250 ms for 30 s of
Auto, steady 12 s after stop. Increment = Auto peak minus camera-only PSS.
The wrapper separately samples both absolute trees at ~100 ms including
startup and teardown. Unsynchronized samplers need not see the same maximum.
One serial pair per build, KiB. Samples are not allocation high-water marks.

## Paired results

| ms, median / p95 / max | 5337b4a | R6 |
|---|---:|---:|
| Worker load (3) | 1781 / 1847 / 1847 | 1423 / 1518 / 1518 |
| Ready (3) | 2725 / 2770 / 2770 | 2278 / 2282 / 2282 |
| First four rows (3) | 2805 / 2934 / 2934 | 2824 / 2894 / 2894 |
| Warm four rows (6) | 1966 / 2089 / 2089 | 2003 / 2139 / 2139 |

Startup improved (16.4% lower median time to shutter). No demonstrated
shutter-to-four speedup: cold median +19 ms, warm +37 ms. Every capture was
over one second. OCR alone was 1583 ms cold / 1588 ms warm at median,
location 597 / 16.5 ms. A faster first row would not meet the scene goal.

Nine candidate replays matched the original ordered reads and decisions,
including confidences. Each examined six jobs (two retries), skipped zero,
produced 2/4 automatic exacts and two explicit choices, no wrong first
exacts, missing cards or duplicates. Demonic Consultation SLC 4 and Samut,
Hazoret's Champion FRA 251 remained exact. Field of the Dead (stack, seven)
and Ashnod's Altar (inset, eighteen) remained unselected choices. Selecting
SLC 33 and CMM 368 and reopening the sheets preserved each manual choice.
The R5 optics test rejects attempted external art requests on the base as
well as R6. Keep that failure visible. The R6 replay blocks external requests,
checks their type and origin, and verifies labels, **not** decoded artwork.
No device or held-out corpus claim.

| KiB | Camera | Warm | Auto peak | Steady | Incremental peak | Full camera peak | Full browser peak | Rows |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 63afaeb | 334872 | 865495 | 1195513 | 998180 | 860641 | 334908 | 1208113 | 2 |
| 5337b4a | 335177 | 864434 | 1238333 | 1134326 | 903156 | 335202 | 1257744 | 4 |
| R6 | 334516 | 793295 | 970861 | 832721 | 636345 | 334516 | 985897 | 4 |

Incremental peak fell 26.1% vs 63afaeb (1.35× ratio), 29.5% vs 5337b4a.
The 10× budget against 63afaeb is 86,064 KiB. Even the candidate **warm**
increment before capture was 458,779 KiB. The older reference is only a
memory comparator: it did not deliver all four rows. The R5 optics wall
samples were 3350 ms (base) and 3540 ms (R6); their complete ordered reads
and decisions matched, and both attempted two blocked art requests.

Rollback: revert the R6 runtime commit and rebuild. Clearing the Rust
switches exercises the JS control; it is not a rollback of the shared worker.
Independent review of the asset lifecycle and evidence is still required.
