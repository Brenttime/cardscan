# Scan Lab: multi-region reads

Only the `SCAN_LAB` build with regional capture sends the new `scene` message.
The normal scanner and shared recognizer have no dependency on scene tracking.

- `regions.mjs` traces edges of either polarity in a smaller isotropic luma image,
  pairs four supported sides and suppresses nested/overlapping proposals. It
  returns up to 12 ordered, full-resolution quads. Only **identical** reduced
  pixels reuse geometry. `detect(frame)` is the stateless entry point; a frame
  is `{width, height, data}` with packed RGBA pixels.
- `regionRead.mjs` uses the long axis and a short-end contrast test to orient
  each card. `orient(frame, region)` gives the source quad in reading order.
  For a light-on-dark letter rail, `stack.mjs` locates the gutters, measures
  shear and glyph spans, then composes a horizontal title strip. OCR runs on
  two title treatments per attempt, not on whole frames. Only the fitted
  paper path reads four short footer strips by default. It alone can call the
  existing `resolve` proof. For diagnostic footer reads on other regional
  layouts too, set `localStorage.setItem('scanlab.diagnosticFooters', '1')`
  before loading the Lab worker (reload after changing it). Remove the key
  and reload to return to normal. These extra reads never feed a proof.
- A repeated exact, unambiguous catalog title can offer local printings via a
  **blocking choice** (`ok:false`), never a printing guess. Two treatments of
  the same pixels are not independent frames. A miss remains a miss. A lone
  conventional candidate can still use the original single-card probe.
- `scene.mjs` associates regions by geometry and interior samples. Auto does
  one region per pass, unexamined before retry before known. A changed region
  can jump ahead of the five-second refresh. A shutter examines all regions
  before retrying the opposite end of uncertain standard cards. Tracks store
  work state, not OCR evidence. `timings.regions[]` contains every attempt,
  including unsuccessful ones: number, layout, rotation, milliseconds, and
  `titles`/`footer` arrays with exact text (including blanks) and confidence.
  An empty `footer` array means skipped, not four blank reads. `rec_calls`
  counts actual OCR batches, not strips. On single-reader fallback see
  `timings.scene` for the regional attempts.
- `ownership.mjs` pairs outlines one-to-one with committed places using
  frame-relative centres and a gate scaled to the smaller card. It matches
  **all** visible outlines, not just the one scheduled for OCR. Region numbers
  link results to boxes within a pass, not across passes. A picker and a proof
  with the same title at different places stay separate, as do two copies of
  the same printing. Only a proof at the owning place can upgrade a picker;
  user choices stay locked. Auto retains places over misses and drops the
  presentation after three distinct empty frames. A shutter starts its own
  presentation. Small motion and unambiguous whole-table quarter turns are
  supported; arbitrary jumps, position swaps and occlusion can be ambiguous.
- The Lab `/cards` cache shares only metadata by printing ID. Each caller
  keeps its own ordered results, evidence, region numbers and picker rows.
  Overlapping requests share pending IDs, not a whole scene response. An
  abort cancels one wait, not another caller's metadata lookup.

## Verification and limits

From the staged `frontend` on brain, run
`node --test src/scanlab/{scene,hydration}.test.mjs` for synthetic geometry,
orientation, picker rejection, scheduling, OCR calls and overlapping hydration.
With the isolated Lab served on loopback port 18571, also run
`node --test src/scanlab/ownership.browser.cjs` for Chromium tests of the real
tray with controlled worker and metadata responses. See the isolated `lean10`
notes `REPRO-multi19r1.md` for camera replay and `REPRO-multi18.md` for the
rollback. Captures and generated crops are not in git.

The two full 2560×1440 JPEG scenes and ten shuffled/cropped quarter-turn and
mixed-orientation controls each yielded one proven printing and two explicit
printing choices in Chromium Auto. This measures a replay stream, not a phone
sensor. Detection needs sufficiently long, nearly parallel, visible borders.
Occlusion, dense overlaps, low contrast, perspective, resampling and small type
can defeat it. In a separate small-angle resampling stress test, two reads on
one scene abstained (unstable number and incorrect stacked title). No footer
proof for a stacked or inset title is inferred from its layout.
