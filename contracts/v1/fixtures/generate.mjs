// Deterministic generator for the v1 contract fixtures.
//
// Fixtures carry serialized metadata only (plan §3): binary buffers are
// represented by a byte length and a sha256 of a SYNTHETIC placeholder, never
// real pixels. Re-running this script reproduces byte-identical files, so the
// committed fixtures and MANIFEST.json hashes are auditable. No timestamps,
// randomness or clock reads. Run: node contracts/v1/fixtures/generate.mjs
import { createHash } from 'node:crypto';
import { writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// Synthetic buffer hash: sha256 of a labelled placeholder string. Deterministic
// and clearly not a real pixel digest.
function synth(tag, bytes) {
  return { byteLength: bytes, sha256: createHash('sha256').update(`cardscan-fixture:${tag}`).digest('hex') };
}

const CORNERS = {
  tl: { x: 0, y: 0 }, tr: { x: 0, y: 0 }, br: { x: 0, y: 0 }, bl: { x: 0, y: 0 },
};
function quad(x, y, w, h) {
  return [
    { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h },
  ];
}
function key(epoch, frameId, regionId, trackId, generation, attemptId) {
  return { epoch, frameId, regionId, trackId, generation, attemptId };
}

const fixtures = {};

// --- empty: a frame with no detected regions ------------------------------
fixtures['empty.json'] = {
  case: 'empty',
  description: 'No cards visible. locate returns zero regions; ownership stays empty.',
  frame: {
    version: 1, epoch: 1, frameId: 1, capturedMs: 0, width: 640, height: 480,
    strideBytes: 640 * 4, rgba8: synth('empty', 640 * 480 * 4), mode: 'auto',
  },
  regions: { epoch: 1, frameId: 1, regions: [] },
};

// --- one upright: a single rotation-0 region -------------------------------
fixtures['one-upright.json'] = {
  case: 'one-upright',
  description: 'One upright card, rotationCW 0, corners already TL/TR/BR/BL.',
  frame: {
    version: 1, epoch: 1, frameId: 7, capturedMs: 12, width: 1920, height: 1080,
    strideBytes: 1920 * 4, rgba8: synth('one-upright', 1920 * 1080 * 4), mode: 'auto',
  },
  regions: {
    epoch: 1, frameId: 7,
    regions: [{
      regionId: 1, trackId: 1, generation: 1,
      corners: quad(200, 300, 400, 560), rotationCW: 0,
      layout: 'standard', quality: 0.9, priority: 1,
    }],
  },
};

// --- three mixed orientations ---------------------------------------------
fixtures['three-mixed.json'] = {
  case: 'three-mixed',
  description: 'Three cards at 0/90/270 degrees. Each region carries its own rotationCW.',
  frame: {
    version: 1, epoch: 1, frameId: 21, capturedMs: 30, width: 1920, height: 1080,
    strideBytes: 1920 * 4, rgba8: synth('three-mixed', 1920 * 1080 * 4), mode: 'auto',
  },
  regions: {
    epoch: 1, frameId: 21,
    regions: [
      { regionId: 1, trackId: 1, generation: 1, corners: quad(120, 200, 300, 420), rotationCW: 0, layout: 'standard', quality: 0.95, priority: 3 },
      { regionId: 2, trackId: 2, generation: 1, corners: quad(500, 200, 300, 420), rotationCW: 90, layout: 'standard', quality: 0.8, priority: 2 },
      { regionId: 3, trackId: 3, generation: 1, corners: quad(900, 200, 300, 420), rotationCW: 270, layout: 'stack', quality: 0.7, priority: 1 },
    ],
  },
};

// --- duplicate title at two positions --------------------------------------
// Two physical cards, same title, distinct tracks. Regions carry no title;
// the duplicate is expressed at the decision layer (two exact rows, same
// printingId, different keys).
fixtures['duplicate-title.json'] = {
  case: 'duplicate-title',
  description: 'Two positions, same title/printing. Two distinct tracks, two exact decisions.',
  frame: {
    version: 1, epoch: 1, frameId: 33, capturedMs: 40, width: 1920, height: 1080,
    strideBytes: 1920 * 4, rgba8: synth('duplicate-title', 1920 * 1080 * 4), mode: 'auto',
  },
  regions: {
    epoch: 1, frameId: 33,
    regions: [
      { regionId: 1, trackId: 1, generation: 1, corners: quad(150, 250, 320, 450), rotationCW: 0, layout: 'standard', quality: 0.92, priority: 2 },
      { regionId: 2, trackId: 2, generation: 1, corners: quad(650, 250, 320, 450), rotationCW: 0, layout: 'standard', quality: 0.92, priority: 1 },
    ],
  },
  result: {
    epoch: 1, frameId: 33,
    decisions: [
      { kind: 'exact', key: key(1, 33, 1, 1, 1, 1), printing: { printingId: 'uuid-demonic-consultation', set: 'SLC', collector: '4', title: 'Demonic Consultation', proof: { title: true, set: true, collector: true } }, finish: 'unknown', finishSource: 'unknown' },
      { kind: 'exact', key: key(1, 33, 2, 2, 1, 1), printing: { printingId: 'uuid-demonic-consultation', set: 'SLC', collector: '4', title: 'Demonic Consultation', proof: { title: true, set: true, collector: true } }, finish: 'unknown', finishSource: 'unknown' },
    ],
  },
};

// --- same printing twice ----------------------------------------------------
// Same as duplicate title but emphasizes quantity: two copies of one printing.
fixtures['same-printing-twice.json'] = {
  case: 'same-printing-twice',
  description: 'Two physical copies of one printing. Quantity 2, one printingId, two tracks.',
  frame: {
    version: 1, epoch: 1, frameId: 40, capturedMs: 44, width: 1280, height: 720,
    strideBytes: 1280 * 4, rgba8: synth('same-printing-twice', 1280 * 720 * 4), mode: 'single',
  },
  regions: {
    epoch: 1, frameId: 40,
    regions: [
      { regionId: 1, trackId: 5, generation: 1, corners: quad(100, 100, 280, 400), rotationCW: 0, layout: 'standard', quality: 0.9, priority: 2 },
      { regionId: 2, trackId: 6, generation: 1, corners: quad(500, 100, 280, 400), rotationCW: 0, layout: 'standard', quality: 0.9, priority: 1 },
    ],
  },
  result: {
    epoch: 1, frameId: 40,
    decisions: [
      { kind: 'exact', key: key(1, 40, 1, 5, 1, 1), printing: { printingId: 'uuid-ashnods-altar', set: 'EMN', collector: '236', title: "Ashnod's Altar", proof: {} }, finish: 'unknown', finishSource: 'unknown' },
      { kind: 'exact', key: key(1, 40, 2, 6, 1, 1), printing: { printingId: 'uuid-ashnods-altar', set: 'EMN', collector: '236', title: "Ashnod's Altar", proof: {} }, finish: 'unknown', finishSource: 'unknown' },
    ],
  },
};

// --- ambiguous swap ---------------------------------------------------------
// Two tracks swapped positions between frames; ownership is ambiguous and must
// not inherit a prior identity. Expressed as a retry decision.
fixtures['ambiguous-swap.json'] = {
  case: 'ambiguous-swap',
  description: 'Tracks crossed positions; ownership ambiguous. Resolve returns retry, not a guessed exact.',
  frame: {
    version: 1, epoch: 1, frameId: 55, capturedMs: 60, width: 1280, height: 720,
    strideBytes: 1280 * 4, rgba8: synth('ambiguous-swap', 1280 * 720 * 4), mode: 'auto',
  },
  regions: {
    epoch: 1, frameId: 55,
    regions: [
      { regionId: 1, trackId: 1, generation: 2, corners: quad(120, 120, 300, 420), rotationCW: 0, layout: 'standard', quality: 0.6, priority: 2 },
      { regionId: 2, trackId: 2, generation: 2, corners: quad(520, 120, 300, 420), rotationCW: 0, layout: 'standard', quality: 0.6, priority: 1 },
    ],
  },
  result: {
    epoch: 1, frameId: 55,
    decisions: [
      { kind: 'retry', key: key(1, 55, 1, 1, 2, 1), reason: 'track crossed positions; ownership ambiguous' },
      { kind: 'retry', key: key(1, 55, 2, 2, 2, 1), reason: 'track crossed positions; ownership ambiguous' },
    ],
  },
};

// --- bad stride (negative) --------------------------------------------------
// strideBytes does not match width*4; the engine must reject before indexing.
fixtures['bad-stride.json'] = {
  case: 'bad-stride',
  description: 'NEGATIVE. strideBytes (2000) != width*4 (2560). locate must return invalid_input.',
  frame: {
    version: 1, epoch: 1, frameId: 61, capturedMs: 66, width: 640, height: 480,
    strideBytes: 2000, rgba8: synth('bad-stride', 2000 * 480), mode: 'auto',
  },
  expect: { ok: false, code: 'invalid_input' },
};

// --- clipped footer (negative) ---------------------------------------------
// A required footer strip is out of bounds; the attempt is vetoed, not dropped.
fixtures['clipped-footer.json'] = {
  case: 'clipped-footer',
  description: 'NEGATIVE. Required footer strip extends past the region; valid=false vetoes.',
  frame: {
    version: 1, epoch: 1, frameId: 72, capturedMs: 70, width: 1280, height: 720,
    strideBytes: 1280 * 4, rgba8: synth('clipped-footer', 1280 * 720 * 4), mode: 'auto',
  },
  regions: {
    epoch: 1, frameId: 72,
    regions: [
      { regionId: 1, trackId: 1, generation: 1, corners: quad(0, 600, 300, 200), rotationCW: 0, layout: 'standard', quality: 0.4, priority: 1 },
    ],
  },
  strips: {
    epoch: 1, frameId: 72,
    strips: [
      { stripId: 1, key: key(1, 72, 1, 1, 1, 1), width: 640, height: 48, rgb8: synth('clipped-footer-strip', 640 * 48 * 3), valid: false, inBounds: false },
    ],
  },
};

// --- contradictory batch (negative) ----------------------------------------
// Two reads for one strip disagree; proof must abstain (choice), never guess.
fixtures['contradictory-batch.json'] = {
  case: 'contradictory-batch',
  description: 'NEGATIVE. Two footer reads disagree on the set code. Resolve abstains to choice.',
  frame: {
    version: 1, epoch: 1, frameId: 88, capturedMs: 80, width: 1280, height: 720,
    strideBytes: 1280 * 4, rgba8: synth('contradictory-batch', 1280 * 720 * 4), mode: 'auto',
  },
  result: {
    epoch: 1, frameId: 88,
    reads: [
      { stripId: 1, key: key(1, 88, 1, 1, 1, 1), text: '0236/259', confidence: 0.6, stage: 'footer', provider: 'cpu', conflicts: ['0235/259'] },
      { stripId: 2, key: key(1, 88, 1, 1, 1, 1), text: '0235/259', confidence: 0.55, stage: 'footer', provider: 'cpu' },
    ],
    decisions: [
      { kind: 'choice', key: key(1, 88, 1, 1, 1, 1), title: 'Field of the Dead', candidateIds: ['uuid-fotd-emn', 'uuid-fotd-ema'], reason: 'conflicting footer reads' },
    ],
  },
};

// --- delayed result after reset (negative) ----------------------------------
// A read arrives after the epoch advanced; it must be rejected as stale.
fixtures['delayed-after-reset.json'] = {
  case: 'delayed-after-reset',
  description: 'NEGATIVE. Reply keyed to epoch 3 arrives after reset to epoch 4. Route as stale.',
  reset: { previousEpoch: 3, newEpoch: 4 },
  lateReply: {
    epoch: 3, frameId: 99,
    decisions: [
      { kind: 'exact', key: key(3, 99, 1, 1, 1, 1), printing: { printingId: 'uuid-late', set: 'X', collector: '1', title: 'Late', proof: {} }, finish: 'unknown', finishSource: 'unknown' },
    ],
  },
  currentEpoch: 4,
  expect: { routed: 'stale' },
};

// Write each fixture deterministically (stable key order via JSON).
const written = [];
for (const [name, value] of Object.entries(fixtures)) {
  writeFileSync(join(HERE, name), JSON.stringify(value, null, 2) + '\n', 'utf8');
  written.push(name);
}

// Build the manifest: sha256 of each fixture file's exact bytes, sorted by name.
const manifest = {
  contractVersion: 1,
  note: 'Synthetic metadata fixtures. Binary buffers are placeholders, not real pixels. Regenerate with generate.mjs.',
  files: {},
};
for (const name of written.slice().sort()) {
  const bytes = readFileSync(join(HERE, name));
  manifest.files[name] = createHash('sha256').update(bytes).digest('hex');
}
writeFileSync(join(HERE, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

console.log(`wrote ${written.length} fixtures + MANIFEST.json`);
for (const name of written) console.log('  ' + name);
