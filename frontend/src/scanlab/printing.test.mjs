import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labChoiceHits, loadPrintings, optionFoil, pickPrinting, unitPrice } from './printing.mjs';

const printing = (i) => ({
  id: `mtg-${i}`, scryfall_id: String(i), set_id: 'abc', number: String(i),
  name: 'Clear Skies', set_name: 'Example set', image_url: `img/${i}`,
  price_currency: 'USD', price_normal: '2.55', price_holofoil: '3.90',
});
const choices = [printing(1), printing(2)];
const [hit] = labChoiceHits([{ number: 1, ok: false, title: 'clear skies', choices }]);
const row = { key: 1, card: hit.card, choose: hit.choose, needsChoice: true, qty: 3 };

test('a choice has no printing identity or presentation metadata, even when the first card is fully priced', () => {
  assert.deepEqual(row.card, { id: 'choose:mtg-1,mtg-2', name: 'Clear Skies' });
  assert.equal(unitPrice(row.card, false), null);
  assert.deepEqual(labChoiceHits([{ ok: true, choices }, { ok: false, choices: [choices[0]] }]), []);
});

test('a pick retains the entire catalog object, never a stale source or a different region', () => {
  const changed = { ...row, qty: 4 };
  const chosen = pickPrinting(changed, row, choices[1], choices);
  assert.equal(chosen.card, choices[1]);
  assert.equal(chosen.qty, 4);
  assert(chosen.userPicked && !chosen.needsChoice);
  for (const stale of [chosen, { ...row, key: 2 }, { ...row, card: choices[0] }, { ...row, choose: [...row.choose] }]) {
    assert.equal(pickPrinting(stale, row, choices[0], choices), stale);
  }
  const wrong = { ...choices[0], set_id: 'bad' };
  assert.equal(pickPrinting(row, row, wrong, [wrong]), row);
  assert.equal(pickPrinting(row, row, choices[0], [choices[1]]), row);
});

test('finish and quotes stay in sync without borrowing trend, another currency or an unavailable finish', () => {
  const foilOnly = { ...choices[0], price_normal: null, price_trend: '3.90' };
  assert.equal(optionFoil(row, foilOnly), true);
  assert.equal(unitPrice(foilOnly, false), null);
  assert.equal(unitPrice(foilOnly, true), 3.9);
  assert.equal(optionFoil({ ...row, foil: true }, { ...choices[1], price_holofoil: null }), false);
  assert.equal(optionFoil({ ...row, foil: true }, choices[1]), true);
  assert.equal(unitPrice({ ...choices[1], price_currency: 'EUR' }, false), null);
  assert.equal(unitPrice({ ...choices[1], price_normal: '0' }, false), null);
});

test('partial or contradictory metadata never shifts candidates; retry a missing sibling without losing the pick', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(path, '/api/cardscan/choices');
    calls.push(JSON.parse(init.body).ids);
    const cards = calls.length === 1 ? [printing(3), { ...choices[0], number: '9' }, choices[1]] : [choices[0]];
    return Response.json({ ok: true, cards });
  });
  const list = await loadPrintings(row);
  assert.equal(list.length, 2);
  assert.equal(list[0].unavailable, true);
  assert.equal(pickPrinting(row, row, list[0], list), row);
  const chosen = pickPrinting(row, row, list[1], list);
  assert.deepEqual(await loadPrintings(chosen), choices);
  assert.deepEqual(calls, [['1', '2'], ['1']]);
});

test('capped search on an already proven title shows every exact print including the current one after 250', async (t) => {
  const cards = Array.from({ length: 511 }, (_, i) => printing(i));
  cards[330].name = 'Clear Skies!'; // normalized alias, not the same catalog title
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    if (path === '/api/search?name=Clear+Skies') return Response.json(cards.slice(0, 250));
    assert.equal(path, '/api/cardscan/choices');
    const ids = JSON.parse(init.body).ids;
    calls.push(ids.length);
    return Response.json({ ok: true, cards: ids.map((id) => cards[id]).reverse() });
  });
  const proof = { key: 4, card: cards[510] };
  const list = await loadPrintings(proof, undefined, async () => cards);
  assert.deepEqual(list, cards.filter((c) => c.name === proof.card.name));
  assert.deepEqual(calls, [250, 250, 11]);
  const picked = pickPrinting(proof, proof, list[340], list);
  assert.equal(picked.choose, list);
  assert.equal(await loadPrintings(picked), list);
});

// A rust row's candidates carry a catalog key, not a card's name. The name is
// the title the camera read, or nothing until metadata arrives; the engine's
// normalized `title` is what the proof was checked against, never a spelling
// anyone printed, so it is not a name.
test('a picker row is named by the camera read, never by a normalized title', () => {
  const candidates = [
    { scryfallId: 'a1', set: 'ema', num: '233' },
    { scryfallId: 'b2', set: 'mh2', num: '080' },
  ];
  const [read] = labChoiceHits([{ ok: false, title: 'clear skies', title_read: 'Clear Skies', choices: candidates }]);
  assert.equal(read.card.name, 'Clear Skies');
  const [blank] = labChoiceHits([{ ok: false, title: 'clear skies', title_read: null, choices: candidates }]);
  assert.equal(blank.card.name, null, 'no name is invented when nothing was read');
  const [mixed] = labChoiceHits([
    {
      ok: false, title: 'clear skies', title_read: 'Clear Skies',
      choices: [{ ...candidates[0], name: 'Clear Skies' }, { ...candidates[1], name: 'Field of the Dead' }],
    },
  ]);
  assert.equal(mixed.card.name, 'Clear Skies', 'contradictory candidate names are not a name either');
});
