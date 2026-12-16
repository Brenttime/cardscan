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
  strips by provenance key, builds an `EvidenceSet`, calls `proof::resolve`, and
  prints one decision per region. It is handed only the raw reads.
- `compare-reads.cjs` — diffs the Rust decisions against the JS control.

## Measured result (3 saved frames, six-strip geometry through ONNX)

Every frame yields 3 regions × (2 title + 4 footer) reads. The JS control
exactly-proves **Demonic Consultation** (SLC #4) in all three frames. Rust
`proof::resolve` agrees on the stack/inset regions (neither auto-proves them;
JS offers a choice, Rust retries on the confidence floor / incomplete bands) but
**misses** the paper region in two of the three frames with *"a title read was
only named by a confusion fold"*, proving it exactly only in the third.

So the Rust engine is **stricter than the JS control on fragment title reads**:
a title strip whose OCR text only matches a catalog title through the
glyph-confusion fold vetoes the whole proof (`resolve` returns `miss`). The JS
control (`recovery.mjs`) accepts those same fragment reads and proves the card.

This is a design divergence in the title gate, not a crash. It is reported, not
force-patched: loosening the title gate to make Rust match the control would be
a blind-threshold change the lane brief forbids.

## What this lane does *not* change

- Diagnostic footers (stack/inset) are collected for diagnosis but `regionRead`
  only calls `resolve` for the paper layout, so diagnostic data is never promoted
  to a live proof.
- No expected printing id is ever fed to the engine.
