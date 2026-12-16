// Tests for the engine host layer (C1): switches, selection, lifecycle and
// the WASM bridge handshake. Pure-logic coverage that runs without a browser
// or a real WASM build; the native module is injected for the bridge tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BASELINE_SWITCHES,
  STORAGE_KEYS,
  isBaseline,
  parseSwitches,
  readSwitches,
  validateSwitch,
} from '../../frontend/src/engine/host/switches.mjs';
import { selectEngine } from '../../frontend/src/engine/host/select.mjs';
import { createInflight, createLifecycle } from '../../frontend/src/engine/host/lifecycle.mjs';
import { CONTRACT_VERSION, createBridge, engineRoles, handshake, parseEnvelope } from '../../frontend/src/engine/host/bridge.mjs';

// ---- switches -----------------------------------------------------------

test('baseline is js/js/cpu and is recognised as baseline', () => {
  assert.deepEqual(
    { ...BASELINE_SWITCHES },
    { vision: 'js', identity: 'js', provider: 'cpu' },
  );
  assert.ok(isBaseline(parseSwitches(null)));
});

test('valid switches are accepted unchanged', () => {
  const s = parseSwitches({ vision: 'rust', identity: 'rust', provider: 'gpu' });
  assert.equal(s.vision, 'rust');
  assert.equal(s.identity, 'rust');
  assert.equal(s.provider, 'gpu');
  assert.deepEqual(s.problems, []);
  assert.ok(!isBaseline(s));
});

test('an invalid value falls back to baseline and is recorded, never thrown', () => {
  const s = parseSwitches({ vision: 'cuda', identity: 7, provider: 'tpu' });
  assert.equal(s.vision, 'js');
  assert.equal(s.identity, 'js');
  assert.equal(s.provider, 'cpu');
  assert.equal(s.problems.length, 3);
  assert.ok(s.problems.every((p) => typeof p === 'string'));
});

test('a missing or non-object input yields the baseline', () => {
  for (const input of [null, undefined, 42, 'rust', []]) {
    const s = parseSwitches(input);
    assert.deepEqual(
      { vision: s.vision, identity: s.identity, provider: s.provider },
      BASELINE_SWITCHES,
    );
  }
});

test('validateSwitch reports the offending role for an unknown role', () => {
  const r = validateSwitch('audio', 'rust');
  assert.equal(r.value, undefined); // no baseline for an unknown role
  assert.match(r.problem, /unknown role audio/);
});

test('readSwitches pulls from storage using the documented keys', () => {
  const store = {
    getItem: (k) => ({
      [STORAGE_KEYS.vision]: 'rust',
      [STORAGE_KEYS.identity]: 'js',
      [STORAGE_KEYS.provider]: 'auto',
    })[k],
  };
  const s = readSwitches(store);
  assert.equal(s.vision, 'rust');
  assert.equal(s.provider, 'auto');
});

test('readSwitches survives a throwing storage and absent storage', () => {
  const throwing = { getItem: () => { throw new Error('denied'); } };
  assert.deepEqual(
    { ...readSwitches(throwing) },
    { ...BASELINE_SWITCHES, problems: [] },
  );
  assert.deepEqual({ ...readSwitches(null) }, { ...BASELINE_SWITCHES, problems: [] });
});

// ---- selection ----------------------------------------------------------

test('selection defaults to the JS baseline', () => {
  const sel = selectEngine(BASELINE_SWITCHES);
  assert.equal(sel.vision, 'js');
  assert.equal(sel.identity, 'js');
  assert.equal(sel.servedProvider, 'cpu');
  assert.ok(sel.baseline);
  assert.deepEqual(sel.fallbacks, []);
});

test('a rust request is served when the engine is linked', () => {
  const sel = selectEngine(
    { vision: 'rust', identity: 'rust', provider: 'cpu' },
    { visionRust: true, identityRust: true },
  );
  assert.equal(sel.vision, 'rust');
  assert.equal(sel.identity, 'rust');
  assert.ok(!sel.baseline);
  assert.deepEqual(sel.fallbacks, []);
});

test('a rust request falls back to JS and records why when not linked', () => {
  const sel = selectEngine(
    { vision: 'rust', identity: 'rust', provider: 'cpu' },
    { visionRust: false },
  );
  assert.equal(sel.vision, 'js');
  assert.equal(sel.identity, 'js');
  assert.equal(sel.fallbacks.length, 2);
  assert.ok(sel.fallbacks.every((f) => f.requested === 'rust' && f.served === 'js'));
  assert.ok(sel.fallbacks.every((f) => f.reason.includes('not linked')));
});

test('an unavailable engine key is treated as not linked', () => {
  const sel = selectEngine({ vision: 'rust', identity: 'js', provider: 'cpu' }, {});
  assert.equal(sel.vision, 'js');
  assert.equal(sel.fallbacks.length, 1);
});

test('a gpu/auto provider on the JS identity falls back to CPU and is recorded', () => {
  const sel = selectEngine({ vision: 'js', identity: 'js', provider: 'gpu' });
  assert.equal(sel.servedProvider, 'cpu');
  assert.equal(sel.provider, 'gpu'); // the request is still reported
  assert.ok(!sel.baseline);
  assert.equal(sel.fallbacks.length, 1);
  assert.equal(sel.fallbacks[0].role, 'provider');
});

// ---- lifecycle ----------------------------------------------------------

test('epochs increment and only the live epoch is current', () => {
  const lc = createLifecycle();
  assert.equal(lc.epoch(), 0);
  const e1 = lc.begin();
  const e2 = lc.begin();
  assert.equal(e1, 1);
  assert.equal(e2, 2);
  assert.ok(!lc.isCurrent(e1)); // superseded
  assert.ok(lc.isCurrent(e2)); // live
  lc.reset();
  assert.equal(lc.epoch(), 0);
  assert.ok(lc.isCurrent(0));
  assert.ok(!lc.isCurrent(e2));
});

test('inflight settles the current epoch and drops a stale one', () => {
  const lc = createLifecycle();
  const inflight = createInflight(lc);
  lc.begin(); // epoch 1: the call is issued here
  inflight.track('a');
  assert.equal(inflight.outstanding(), 1);
  assert.equal(inflight.settle('a'), true); // same epoch: applied
  assert.equal(inflight.outstanding(), 0);

  // A call issued in epoch 1, then a restart opens epoch 2: the old result is
  // stale and must be dropped, not applied to the new presentation.
  lc.begin();
  inflight.track('b');
  lc.begin(); // supersede epoch 2 with epoch 3
  assert.equal(inflight.settle('b'), false);
  assert.equal(inflight.outstanding(), 1); // still outstanding, just stale
  lc.reset(); // back to epoch 0, which epoch 2 is not
  assert.equal(inflight.settle('b'), false);
});

test('an unknown id never settles', () => {
  const inflight = createInflight(createLifecycle());
  assert.equal(inflight.settle('nope'), false);
});

test('clear discards every outstanding call', () => {
  const lc = createLifecycle();
  lc.begin();
  const inflight = createInflight(lc);
  inflight.track('a');
  inflight.track('b');
  assert.equal(inflight.outstanding(), 2);
  inflight.clear();
  assert.equal(inflight.outstanding(), 0);
});

// ---- bridge -------------------------------------------------------------

const okNative = () => ({
  contract_version: () => CONTRACT_VERSION,
  abi_json: () => JSON.stringify({
    contract_version: CONTRACT_VERSION,
    role: 'bridge',
    capabilities: ['scalar', 'cpu'],
    engines: ['vision', 'identity'],
    build_id: 'test-build',
  }),
  check_frame_meta: () => JSON.stringify({ ok: true, value: null }),
  vision_locate: () => new Uint8Array([1, 2, 3, 4]),
  vision_sample: () => JSON.stringify({ ok: true, value: { strips: [], count: 0 } }),
  strip_rgb: () => null,
  release_strips: () => JSON.stringify({ ok: true, value: null }),
  identity_load: () => JSON.stringify({ ok: true, value: { printings: 1, names: 1, charset: 3, format: 1 } }),
  identity_plan: () => JSON.stringify({ ok: true, value: { regions: [] } }),
  identity_decode: () => JSON.stringify({ ok: true, value: { text: '', confidence: 0, steps: 0, keptSteps: 0 } }),
  identity_resolve: () => JSON.stringify({ ok: false, code: 'unsupported', key: 'catalog' }),
  engine_reset: () => JSON.stringify({ ok: true, value: null }),
});

test('parseEnvelope reads an ok envelope', () => {
  const r = parseEnvelope(JSON.stringify({ ok: true, value: { n: 1 } }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { n: 1 });
});

test('parseEnvelope reads an error envelope and keeps the key', () => {
  const r = parseEnvelope(JSON.stringify({ ok: false, code: 'invalid_input', key: 'k1' }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_input');
  assert.equal(r.key, 'k1');
});

test('parseEnvelope maps an unknown code to internal', () => {
  const r = parseEnvelope(JSON.stringify({ ok: false, code: 'not_a_code' }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'internal');
});

test('parseEnvelope surfaces malformed JSON instead of swallowing it', () => {
  for (const bad of ['not json', '', 'null', '42', '{"ok":"yes"}']) {
    const r = parseEnvelope(bad);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'internal');
    assert.equal(r.key, 'malformed_envelope');
  }
});

test('handshake reports an absent bridge as unsupported', () => {
  for (const native of [null, undefined, {}, { contract_version: () => 1 }]) {
    const h = handshake(native);
    assert.equal(h.ok, false);
    assert.equal(h.code, 'unsupported');
  }
});

test('handshake hard-stops on a version mismatch', () => {
  const native = okNative();
  native.contract_version = () => 999;
  const h = handshake(native);
  assert.equal(h.ok, false);
  assert.equal(h.code, 'unsupported');
  assert.match(h.detail, /v999/);
});

test('handshake succeeds for a matching build and exposes the abi', () => {
  const h = handshake(okNative());
  assert.equal(h.ok, true);
  assert.equal(h.version, CONTRACT_VERSION);
  assert.deepEqual(h.abi.capabilities, ['scalar', 'cpu']);
  assert.equal(h.abi.role, 'bridge');
  assert.deepEqual(h.abi.engines, ['vision', 'identity']);
});

test('handshake hard-stops on a stale or partial build instead of dispatching', () => {
  // A bundle from an older tree: it still handshakes on version, but the
  // engine exports this host calls are missing. That is a hard stop, never a
  // silent downgrade into a subset of the API.
  const native = okNative();
  delete native.vision_locate;
  delete native.identity_resolve;
  const h = handshake(native);
  assert.equal(h.ok, false);
  assert.equal(h.code, 'unsupported');
  assert.match(h.detail, /stale or partial/);
  assert.match(h.detail, /vision_locate/);
});

test('engineRoles reports linked roles and treats an absent list as none', () => {
  assert.deepEqual(engineRoles({ engines: ['vision', 'identity'] }), { vision: true, identity: true });
  assert.deepEqual(engineRoles({ engines: ['vision'] }), { vision: true, identity: false });
  assert.deepEqual(engineRoles({}), { vision: false, identity: false });
  assert.deepEqual(engineRoles(null), { vision: false, identity: false });
});

test('createBridge exposes an unavailable facade without throwing', () => {
  const b = createBridge(null);
  assert.equal(b.available, false);
  assert.equal(b.handshake.ok, false);
  assert.deepEqual(b.roles, { vision: false, identity: false });
  assert.deepEqual(b.checkFrameMeta({}), { ok: false, code: 'unsupported', key: 'bridge-unavailable' });
  assert.deepEqual(b.visionLocate({}, new Uint8Array(4)), { ok: false, code: 'unsupported', key: 'bridge-unavailable' });
  assert.deepEqual(b.identityResolve({}, 'paper', []), { ok: false, code: 'unsupported', key: 'bridge-unavailable' });
  assert.equal(b.stripRgb(0), null);
});

test('createBridge wraps calls and parses their envelopes', () => {
  const b = createBridge(okNative());
  assert.equal(b.available, true);
  assert.deepEqual(b.roles, { vision: true, identity: true });
  assert.equal(b.checkFrameMeta({ width: 640, height: 480, strideBytes: 2560, byteLength: 1228800 }).ok, true);
  // locate succeeds with the codec stream as a typed buffer, not JSON.
  const located = b.visionLocate({ epoch: 1, frameId: 1, capturedMs: 2, width: 64, height: 64, strideBytes: 256 }, new Uint8Array(64 * 64 * 4));
  assert.equal(located.ok, true);
  assert.ok(located.value instanceof Uint8Array);
  assert.deepEqual(b.identityResolve({ epoch: 1 }, 'paper', []), { ok: false, code: 'unsupported', key: 'catalog' });
  assert.deepEqual(b.identityLoad('v\t1\n', ''), { ok: true, value: { printings: 1, names: 1, charset: 3, format: 1 } });
});

test('a native module that throws during the handshake is surfaced', () => {
  const native = okNative();
  native.abi_json = () => { throw new Error('boom'); };
  const h = handshake(native);
  assert.equal(h.ok, false);
  assert.equal(h.code, 'internal');
  assert.match(h.detail, /boom/);
});
