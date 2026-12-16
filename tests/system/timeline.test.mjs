// Tests for the append-only presentation timeline (C0).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTimeline, EVENT_TYPES } from '../../frontend/src/engine/host/timeline.mjs';

test('records events in order with an injected clock', () => {
  let t = 0;
  const tl = createTimeline({ now: () => t });
  t = 100; tl.record('presented', { frameId: 1 });
  t = 150; tl.record('status', { text: 'reading' });
  t = 300; tl.record('exact', { printingId: 'uuid-a' });
  assert.equal(tl.events.length, 3);
  assert.deepEqual(tl.events.map((e) => e.type), ['presented', 'status', 'exact']);
  assert.equal(tl.presentedAt, 100);
});

test('a correction is a new event, not an edit of the old one', () => {
  const tl = createTimeline({ now: () => 5 });
  tl.record('presented');
  tl.record('exact', { printingId: 'wrong', row: 1 });
  tl.record('correction', { printingId: 'right', row: 1 });
  assert.equal(tl.events.length, 3);
  assert.equal(tl.events[1].printingId, 'wrong'); // original preserved
  assert.equal(tl.events[2].printingId, 'right');
});

test('rejects an unknown event type', () => {
  const tl = createTimeline({ now: () => 0 });
  assert.throws(() => tl.record('guessed', {}), /unknown event type/);
});

test('rejects an event that predates the presented marker', () => {
  const tl = createTimeline({ now: () => 0 });
  tl.record('presented', {}, 200);
  assert.throws(() => tl.record('exact', {}, 150), /predates the presented marker/);
});

test('presentation can only be labelled once', () => {
  const tl = createTimeline({ now: () => 0 });
  tl.record('presented', {}, 10);
  assert.throws(() => tl.record('presented', {}, 20), /already labelled/);
});

test('rejects a non-finite or negative timestamp', () => {
  const tl = createTimeline({ now: () => 0 });
  assert.throws(() => tl.record('status', {}, -1), /finite non-negative/);
  assert.throws(() => tl.record('status', {}, NaN), /finite non-negative/);
});

test('snapshot is detached, frozen and unaffected by later events', () => {
  const tl = createTimeline({ now: () => 0 });
  tl.record('presented', {}, 1);
  const snap = tl.snapshot();
  assert.ok(Object.isFrozen(snap));
  assert.ok(Object.isFrozen(snap[0]));
  // Growing the live timeline must not touch the already-taken snapshot.
  tl.record('exact', { printingId: 'uuid-a' }, 2);
  assert.equal(snap.length, 1);
  assert.equal(tl.events.length, 2);
});

test('event type list matches the metrics contract vocabulary', () => {
  assert.deepEqual([...EVENT_TYPES], ['presented', 'status', 'exact', 'quantity', 'correction', 'manualPick', 'painted']);
});
