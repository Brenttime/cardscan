# B2 — browser scene path → Rust `proof::resolve`

The B2 lane is the missing end-to-end test: the live browser scene path
(`scene.mjs` → `regionRead.mjs`, ONNX) must produce the real per-region reads,
and those raw reads must be fed to the Rust identity engine's `proof::resolve`
with complete provenance — never the expected printing id — and the automatic
exactly-proved result compared against the JS control the same scene produced.

## Harness (no private pixels committed)

- `scene-b2.cjs` — Playwright drives the real `/lab/` app over a saved JPEG fed
  through `getUserMedia`, with `scanlab.diagnosticFooters=1` set before load, and
  the shutter pressed so **every** region is examined in one pass (`auto=false`).
  It captures, per region, the raw six-strip reads (title ×2, footer ×4) with
  confidence, plus the JS control's answer, stashed privately on the page.
- `resolve-reads.cjs` — converts those reads to the 9-column TSV the Rust
  resolver reads (region, frame, generation, attempt, layout, strip, kind,
  confidence, text). Region ids are unique per frame (`f<frame>r<region>`).
- `resolve_reads.rs` (`rust/identity/examples/`) — the Rust side: groups the
  strips by provenance key, builds an `EvidenceSet`, calls `proof::resolve`,
  `proof::resolve_regional` and `proof::picker`, and prints one decision per
  region carrying all three outcomes. It is handed only the raw reads.
- `compare-reads.cjs` — diffs the Rust decisions against the JS control, keeping
  an exact proof, a title choice and a retry as three distinct outcomes.

## Band roles are fixed at source

The first revision of this lane mislabelled the card-face footer bands: it called
the first two footer bands the set code and the last two the collector number.
The control's own reads show the opposite - the first pair decodes to `0004`
(the collector number) and the second to `SLCEN` (the set code) - and
`recovery.mjs` destructures the six reads as `[a, b, n, m, s, t]` in that order.
The mislabel is corrected at source in three places that must agree:
`layout.rs` `Layout::footer_role`, `adapter.mjs` `footer_role`, and
`resolve-reads.cjs` `footerRole`. A card face samples its collector number in the
first two footer bands and its set code in the last two; a rail or an inset keeps
the column order its own bands name. `compare-reads.cjs` re-checks the roles
against the layout before counting any agreement, so mislabelled evidence is
rejected rather than argued into a result.

## Measured result (3 saved frames, six-strip geometry through ONNX)

Every frame yields 3 regions × (2 title + 4 footer) reads. The JS control
exactly-proves **Demonic Consultation** (SLC #4, Scryfall
`4f2f0fda-592f-4420-9703-defa07ffa2dc`) in all three frames.

Two Rust policies now run side by side on the same raw reads:

* `proof::resolve` - the strict general engine. It keeps its title veto: on the
  two frames whose title strips only reach the catalog through the glyph
  confusion fold it returns `miss` (*"a title read was only named by a
  confusion fold"*), and proves the third exactly. This strictness is the
  maintainer's decision and is **not** loosened.
* `proof::resolve_regional` - the control's conservative paper rule ported whole
  from `frontend/src/scanlab/recovery.mjs`. It reads only the card's own footer,
  requires the two collector bands to be one repeated four digit number and the
  two set bands to be one English set code, names exactly one non-sheet
  printing, and fixes the title by a shared long terminal token and a full-index
  cross-check - never by a confusion fold. It exactly-proves Demonic Consultation
  in **all three** frames, matching the JS control, and correctly refuses the
  stack and inset regions (*"the regional rule reads the card's own footer"*).
* `proof::picker` - the control's title picker ported whole from the picker in
  `frontend/src/scanlab/regionRead.mjs`. When the exact footer cannot prove a
  printing, the picker reads the two title strips and, if they are two strong
  agreeing reads of a real catalog title that is not excluded, not an alias, not
  a confusion-fold collision, and names between two and sixty-four printings, it
  opens a **choice** between them - never a proof. It reproduces the control's
  choice for the stack (*Field of the Dead*, seven printings) and inset (*Ashnod's
  Altar*, eighteen printings) regions, and returns a retry - never a choice - for
  the paper regions, where the regional rule already proved the card.

`compare-reads.cjs` reproduces the control's `proof || picker || retry` decision
on the Rust side and keeps the three outcomes distinct: the paper regions prove
exactly and identically in both the control and the regional rule; the stack and
inset regions are offered a choice by the control **and** by the picker, with the
same title and the same number of printings to choose between. A choice is never
counted as agreement with a retry or a miss, and no region auto-proves a card it
did not read. With the roles corrected, all nine regions agree.

A confusion fold alone can never authorize a proof through the regional rule or
the picker, and no expected printing id is ever fed to any policy.

## What this lane does *not* change

- Diagnostic footers (stack/inset) are collected for diagnosis but `regionRead`
  only calls `resolve` for the paper layout, so diagnostic data is never promoted
  to a live proof.
- No expected printing id is ever fed to the engine.
