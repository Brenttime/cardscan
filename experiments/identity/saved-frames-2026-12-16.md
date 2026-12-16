# Saved frames through the baseline reader (2026-12-16)

Question asked: do the saved Brain images reach the identity lane, and does
the Rust engine lose exacts (including *Demonic Consultation*) on them?

Run: `bash experiments/identity/replay-saved-frames.sh` (Brain, `~/scrybox-ci`).

| frame | size (B) | status | verdict | rec calls |
| --- | --- | --- | --- | --- |
| `lean10/dec15.jpg` | 943203 | ready | bothMiss | 3 |
| `scanlab/page204358/captures/multi.jpg` | 914120 | too blurry | bothMiss | 0 |
| `scanlab/page204358/captures/final.jpg` | 916838 | too blurry | bothMiss | 0 |

Cold and `--stream --auto --guess` give the same verdicts: 3 frames, 0 client
matches, 0 guesses, 0 wrong, 3 `bothMiss`, gated `ready 1 / too blurry 2`.

* `multi.jpg` and `final.jpg` never leave the sharpness gate (sharpness 243.2
  and 279.4), so no region is read at all and no strip is ever requested.
* `dec15.jpg` reaches the title read and fails there with "no confident card
  title": its title candidates are `KV .73`, `E .41`, `KV .51`, `KV .68`,
  `NO .65` - short fragments from a 622x797 box, not a title line.

Consequences, stated plainly:

1. No footer strip was produced for any of the three frames, so the Rust
   engine was never reached on them. Nothing was lost *by the engine* on
   these images, and *Demonic Consultation* never came within reach of the
   proof path. This is an upstream result, not a pass for the engine.
2. The reader these images exercise is `shared/clientScan/pipeline.mjs`. The
   scanlab region reader (`frontend/src/scanlab/regionRead.mjs`) is a
   different entry point and was not run here; it skips footer reads unless
   the layout is paper or `env.diagnosticFooters`, and proves only paper.
3. The client index this harness loads reports 37449 names / 104517
   printings, while `catalog.dump` used by `tests/identity/oracle.rs` holds
   104527 printings. The two are different snapshots of the index; any
   comparison between them has to say so.

What this lane changed as a result: `frontend/src/engine/identity/adapter.mjs`
no longer leaves `stack` and `inset` title-only. Both layouts now ask for the
same six bands the engine's proof reads - two titles, two set codes, two
collector numbers - in their own geometry (`rail` bands sit lower than a card
face's because a sleeve covers the top; `inset` bands sit inside a fitted
border), carry the full v1 request key, and are marked `required`.
