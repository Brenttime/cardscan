import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// Vite resolves extensionless client imports; Node does not.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); } catch (e) {
    if (spec.startsWith('.') && !/\\.[mc]?js$/.test(spec)) return next(spec + '.js', ctx);
    throw e;
  }
}`)
);
globalThis.localStorage = { getItem: () => null };
globalThis.window = globalThis;
const { hydrateResults } = await import('../utils/clientScan.js');
const proof = (number, id) => ({ number, ok: true, scryfallId: id, title: `title ${id}`, via: 'auto' });
const pick = { number: 1, ok: false, choices: [{ id: 'A1' }, { id: 'A2' }], localChoices: true };

function fixture(t) {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(url, '/api/cardscan/cards');
    const { results } = JSON.parse(body);
    calls.push(results.map((r) => r.scryfallId));
    await gate;
    const rows = results.map((x) => ({ ...x, ok: true, card: { id: 'mtg-' + x.scryfallId, name: x.title } }));
    return { ok: true, json: async () => ({ ok: true, results: rows.reverse() }) };
  });
  return { calls, release };
}

test('Auto hydration + shutter join: each caller retains its own picker, order and evidence', async (t) => {
  const { calls, release } = fixture(t);
  const b = proof(2, 'B');
  const auto = hydrateResults([b]);
  const shutter = hydrateResults([pick, { ...b, via: 'shutter', title_raw: ['two'] }]);
  release();
  const [first, second] = await Promise.all([auto, shutter]);
  assert.deepEqual(calls, [['B']]);
  assert.deepEqual(
    second.map((x) => x.number),
    [1, 2]
  );
  assert.equal(second[0], pick);
  assert.equal(second[1].card.id, 'mtg-B');
  assert.equal(second[1].via, 'shutter');
  assert.deepEqual(second[1].title_raw, ['two']);
  assert.equal(first.length, 1);
  assert.equal(first[0].via, 'auto');
});

test('partial overlap, renumbered and repeated proofs share only card data, including cache hits', async (t) => {
  const { calls, release } = fixture(t);
  const first = hydrateResults([proof(2, 'C'), pick, proof(3, 'D')]);
  const second = hydrateResults([proof(2, 'E'), proof(3, 'C'), pick, proof(5, 'C')]);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(calls, [['C', 'D'], ['E']]);
  assert.deepEqual(
    a.map((x) => x.card?.id),
    ['mtg-C', undefined, 'mtg-D']
  );
  assert.deepEqual(
    b.map((x) => x.card?.id),
    ['mtg-E', 'mtg-C', undefined, 'mtg-C']
  );
  assert.deepEqual(
    b.map((x) => x.number),
    [2, 3, 1, 5]
  );
  const [cached] = await hydrateResults([{ ...proof(99, 'C'), via: 'new read' }]);
  assert.equal(cached.via, 'new read');
  assert.equal(cached.number, 99);
  assert.equal(calls.length, 2);
});

test('cancelling one Lab caller does not cancel or redirect a joined read', async (t) => {
  const { calls, release } = fixture(t);
  const cancel = new AbortController();
  const first = hydrateResults([proof(1, 'F')], cancel.signal);
  const second = hydrateResults([pick, proof(2, 'F')]);
  const stopped = assert.rejects(first, { name: 'AbortError' });
  cancel.abort();
  release();
  await stopped;
  assert.equal((await second)[1].card.id, 'mtg-F');
  assert.deepEqual(calls, [['F']]);
});

test('capped requests: all twelve distinct proofs hydrate and an existing card is left alone', async (t) => {
  const { calls, release } = fixture(t);
  const ready = { ...proof(0, 'ready'), card: { id: 'existing' } };
  const batch = Array.from({ length: 12 }, (_, i) => proof(i + 1, `batch${i}`));
  const wait = hydrateResults([ready, ...batch]);
  release();
  const [first, ...rest] = await wait;
  assert.equal(first, ready);
  assert.deepEqual(
    calls.map((x) => x.length),
    [8, 4]
  );
  assert.deepEqual(
    rest.map((x) => x.card.id),
    batch.map((x) => 'mtg-' + x.scryfallId)
  );
});

test('a missing proof rejects only its callers; a retry can join the successful cache', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { results } = JSON.parse(body);
    calls++;
    const found = results.filter((x) => calls > 1 || x.scryfallId !== 'missing');
    return {
      ok: true,
      json: async () => ({
        ok: true,
        results: found.map((x) => ({ ...x, ok: true, card: { id: x.scryfallId } })),
      }),
    };
  });
  const both = [proof(3, 'found'), proof(1, 'missing')];
  const failed = assert.rejects(hydrateResults(both), /hydrate incomplete/);
  const joined = await hydrateResults([pick, proof(2, 'found')]);
  await failed;
  assert.equal(joined[1].card.id, 'found');
  assert.deepEqual(
    (await hydrateResults(both)).map((x) => x.card.id),
    ['found', 'missing']
  );
  assert.equal(calls, 2);
});
