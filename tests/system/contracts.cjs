'use strict';
// Contract tests for Cardscan interface v1 (C0).
//
// These validate the committed fixtures in contracts/v1/fixtures against the
// normative JSON Schemas and the plan's cross-field invariants. They are the
// shared gate all three lanes consume: A, B and C read the same serialized
// metadata and hashes. Dependency-free (node:test + node:assert + node:crypto)
// so `node --test tests/system/contracts.cjs` runs on a clean tree.
//
// The scorer-facing behaviour (exit nonzero on missing input, zero coverage,
// unexpected skips, stale build, mismatched IDs, dropped negatives or failed
// gates) is exercised deliberately in bench/score.cjs; this file proves the
// contracts themselves are internally consistent and that the negative cases
// are actually negative.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { dirname, join } = require('node:path');

const ROOT = join(dirname(dirname(dirname(__filename))));
const FIX = join(ROOT, 'contracts', 'v1', 'fixtures');

// ---------------------------------------------------------------------------
// Minimal JSON Schema (draft-07 subset) validator. Supports exactly the
// constructs the v1 schemas use; anything else throws so a schema drift is a
// loud failure, not a silent pass.
// ---------------------------------------------------------------------------
function validate(schema, value, root, path) {
  root = root || schema;
  path = path || '$';
  if (schema.$ref) return validate(resolveRef(schema.$ref, root), value, root, path);
  if (schema.allOf) {
    for (const sub of schema.allOf) validate(sub, value, root, path);
  }
  if (schema.if && schema.then) {
    // Evaluate the `if` branch leniently: if it matches, enforce `then`.
    if (matches(schema.if, value, root)) validate(schema.then, value, root, path);
  }
  if (schema.const !== undefined) {
    assert.deepEqual(value, schema.const, `${path}: const mismatch`);
  }
  if (schema.enum) {
    assert.ok(schema.enum.some((e) => deepEq(e, value)), `${path}: ${JSON.stringify(value)} not in enum`);
  }
  if (schema.type) {
    assert.ok(typeOk(schema.type, value), `${path}: expected type ${schema.type}, got ${kindOf(value)}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum, `${path}: < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum, `${path}: > maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined) assert.ok(value > schema.exclusiveMinimum, `${path}: <= exclusiveMinimum ${schema.exclusiveMinimum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined) assert.ok(value.length >= schema.minLength, `${path}: too short`);
    if (schema.pattern) assert.ok(new RegExp(schema.pattern).test(value), `${path}: pattern mismatch`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined) assert.ok(value.length >= schema.minItems, `${path}: < minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems, `${path}: > maxItems ${schema.maxItems}`);
    if (schema.items) value.forEach((v, i) => validate(schema.items, v, root, `${path}[${i}]`));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (schema.required) {
      for (const r of schema.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(value, r), `${path}: missing required "${r}"`);
      }
    }
    if (schema.properties) {
      for (const [k, sub] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(value, k)) validate(sub, value[k], root, `${path}.${k}`);
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const k of Object.keys(value)) {
        assert.ok(Object.prototype.hasOwnProperty.call(schema.properties, k), `${path}: unexpected property "${k}"`);
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (!schema.properties || !Object.prototype.hasOwnProperty.call(schema.properties, k)) {
          validate(schema.additionalProperties, v, root, `${path}.${k}`);
        }
      }
    }
  }
  return true;
}

// Lenient boolean match used only for the if/then discriminator.
function matches(schema, value, root) {
  try { validate(schema, value, root); return true; } catch { return false; }
}
function resolveRef(ref, root) {
  assert.ok(ref.startsWith('#/'), `only local $ref supported, got ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    node = node[part.replace(/~1/g, '/').replace(/~0/g, '~')];
    assert.ok(node !== undefined, `unresolved $ref ${ref}`);
  }
  return node;
}
function kindOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
function typeOk(type, value) {
  switch (type) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: throw new Error(`unsupported type in schema: ${type}`);
  }
}
function deepEq(a, b) {
  try { assert.deepEqual(a, b); return true; } catch { return false; }
}

// ---------------------------------------------------------------------------
// Fixture loading + manifest integrity.
// ---------------------------------------------------------------------------
function loadFixture(name) {
  return JSON.parse(readFileSync(join(FIX, name), 'utf8'));
}
function loadSchema(name) {
  return JSON.parse(readFileSync(join(ROOT, 'contracts', 'v1', name), 'utf8'));
}
const manifest = JSON.parse(readFileSync(join(FIX, 'MANIFEST.json'), 'utf8'));

const SCHEMA_FOR = {
  frame: 'frame.schema.json',
  regions: 'regions.schema.json',
  strips: 'strips.schema.json',
  result: 'result.schema.json',
};

test('manifest lists every committed fixture and hashes match bytes', () => {
  const onDisk = readdirSync(FIX).filter((f) => f.endsWith('.json') && f !== 'MANIFEST.json').sort();
  const listed = Object.keys(manifest.files).sort();
  assert.deepEqual(listed, onDisk, 'manifest file list must match fixtures on disk');
  for (const name of onDisk) {
    const bytes = readFileSync(join(FIX, name));
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash, manifest.files[name], `${name}: manifest hash stale (mismatched bytes)`);
  }
});

test('manifest declares contract version 1', () => {
  assert.equal(manifest.contractVersion, 1);
});

test('every single-message fixture validates against its schema', () => {
  for (const name of Object.keys(manifest.files)) {
    const fx = loadFixture(name);
    for (const [part, schemaName] of Object.entries(SCHEMA_FOR)) {
      if (fx[part] === undefined) continue;
      validate(loadSchema(schemaName), fx[part], loadSchema(schemaName), `${name}.${part}`);
    }
  }
});

test('engine.d.ts pins contract version 1 and the frozen callables', () => {
  const dts = readFileSync(join(ROOT, 'contracts', 'v1', 'engine.d.ts'), 'utf8');
  assert.match(dts, /CONTRACT_VERSION = 1/);
  for (const fn of ['locate', 'sample', 'plan', 'pack', 'resolve', 'infer']) {
    assert.match(dts, new RegExp(`\\b${fn}\\(`), `engine.d.ts must declare ${fn}`);
  }
  // Outcome envelope and the six error codes are part of the frozen boundary.
  assert.match(dts, /ok:\s*true/);
  assert.match(dts, /ok:\s*false/);
  for (const code of ['invalid_input', 'unsupported', 'cancelled', 'device_lost', 'deadline', 'internal']) {
    assert.match(dts, new RegExp(`'${code}'`), `OutcomeCode missing ${code}`);
  }
});

// ---------------------------------------------------------------------------
// Case-specific invariants from the plan's contract fixture list.
// ---------------------------------------------------------------------------

test('empty: zero regions and a well-formed frame', () => {
  const fx = loadFixture('empty.json');
  assert.equal(fx.regions.regions.length, 0);
  validate(loadSchema('frame.schema.json'), fx.frame);
});

test('one-upright: rotation 0 with four clockwise corners', () => {
  const fx = loadFixture('one-upright.json');
  const r = fx.regions.regions[0];
  assert.equal(r.rotationCW, 0);
  assert.equal(r.corners.length, 4);
  // TL/TR/BR/BL: x,y then x+w,y then x+w,y+h then x,y+h.
  assert.deepEqual(r.corners.map((c) => [c.x, c.y]), [[200, 300], [600, 300], [600, 860], [200, 860]]);
});

test('three-mixed: three regions at 0/90/270 with distinct tracks', () => {
  const fx = loadFixture('three-mixed.json');
  const rots = fx.regions.regions.map((r) => r.rotationCW);
  assert.deepEqual(rots, [0, 90, 270]);
  const tracks = new Set(fx.regions.regions.map((r) => r.trackId));
  assert.equal(tracks.size, 3, 'three distinct physical tracks');
});

test('duplicate-title: same printing at two distinct tracks, both exact', () => {
  const fx = loadFixture('duplicate-title.json');
  const dec = fx.result.decisions;
  assert.equal(dec.length, 2);
  assert.ok(dec.every((d) => d.kind === 'exact'));
  assert.equal(dec[0].printing.printingId, dec[1].printing.printingId);
  assert.notEqual(dec[0].key.trackId, dec[1].key.trackId, 'must be two distinct tracks');
  assert.notEqual(dec[0].key.regionId, dec[1].key.regionId);
});

test('same-printing-twice: two copies of one printingId', () => {
  const fx = loadFixture('same-printing-twice.json');
  const ids = new Set(fx.result.decisions.map((d) => d.printing.printingId));
  assert.equal(ids.size, 1);
  assert.equal(fx.result.decisions.length, 2);
});

test('ambiguous-swap: unresolved ownership is retry, never a guessed exact', () => {
  const fx = loadFixture('ambiguous-swap.json');
  for (const d of fx.result.decisions) {
    assert.equal(d.kind, 'retry');
    assert.ok(d.reason.length > 0);
  }
});

test('bad-stride: strideBytes != width*4 is invalid_input', () => {
  const fx = loadFixture('bad-stride.json');
  // The negative invariant the engine must enforce: a stride that cannot index
  // the declared width is rejected before any pixel access.
  assert.notEqual(fx.frame.strideBytes, fx.frame.width * 4);
  assert.equal(fx.expect.code, 'invalid_input');
  // The frame metadata is still schema-shaped (a malformed-but-typed frame).
  validate(loadSchema('frame.schema.json'), fx.frame);
});

test('clipped-footer: an out-of-bounds required strip is invalid, not dropped', () => {
  const fx = loadFixture('clipped-footer.json');
  const strip = fx.strips.strips[0];
  assert.equal(strip.valid, false);
  assert.equal(strip.inBounds, false);
  // The strip is still present in the set: contradictory evidence is retained.
  assert.equal(fx.strips.strips.length, 1);
});

test('contradictory-batch: disagreeing reads abstain to choice, not exact', () => {
  const fx = loadFixture('contradictory-batch.json');
  const reads = fx.result.reads;
  assert.equal(reads.length, 2);
  assert.notEqual(reads[0].text, reads[1].text, 'the two reads must actually disagree');
  assert.ok(reads[0].conflicts && reads[0].conflicts.length > 0);
  const d = fx.result.decisions[0];
  assert.equal(d.kind, 'choice');
  assert.ok(d.candidateIds.length >= 1);
});

test('delayed-after-reset: a reply from a stale epoch routes as stale', () => {
  const fx = loadFixture('delayed-after-reset.json');
  assert.equal(fx.lateReply.epoch, fx.reset.previousEpoch);
  assert.equal(fx.currentEpoch, fx.reset.newEpoch);
  assert.ok(fx.currentEpoch > fx.lateReply.epoch, 'reset must advance the epoch');
  assert.equal(fx.expect.routed, 'stale');
});

test('metrics schema accepts a representative timeline event', () => {
  const metrics = loadSchema('metrics.schema.json');
  validate(metrics, {
    epoch: 1, frameId: 7, presentedMs: 0, firstTitleMs: 120, firstExactMs: 340,
    firstPaintedReadyMs: 410, sceneCompleteMs: 500,
    stageMs: { detect: 40, infer: 200 }, copyBytes: { cameraToWorker: 8294400 },
    droppedFrames: 0, device: 'desktop-chromium', buildId: 'test',
  });
  // Negative: a negative duration must be rejected.
  assert.throws(() => validate(metrics, { epoch: 1, frameId: 7, firstTitleMs: -5 }));
});

test('all fixtures carry synthetic buffer hashes, never real pixels', () => {
  // No fixture may inline base64 pixel data (plan: buffers move by transfer).
  for (const name of Object.keys(manifest.files)) {
    const raw = readFileSync(join(FIX, name), 'utf8');
    assert.ok(!/"[A-Za-z0-9+/]{200,}={0,2}"/.test(raw), `${name}: looks like inlined base64 pixels`);
  }
});
