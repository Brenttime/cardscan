// The worker supplies printing identities, not catalog metadata. Preserve the
// exact candidate universe (including narrower footer twins) and its order.
import { choiceKey } from '../utils/fastScan.js';

export function labChoiceHits(results) {
  const hits = [];
  for (const r of results) {
    if (r.ok || r.guess || !Array.isArray(r.choices) || r.choices.length < 2) continue;
    const choose = r.choices.map((c) => {
      if (!c) return null;
      const uid = c.scryfall_id || c.scryfallId || c.id?.replace(/^mtg-/, '');
      return { id: `mtg-${uid}`, scryfall_id: uid, set_id: c.set_id ?? c.set, number: c.number ?? c.num };
    });
    if (choose.some((c) => !c?.scryfall_id || !c.set_id || c.number == null)) continue;
    // A row has a stable presence key but NO printing, price, foil or art.
    // Its name is metadata or the camera's own read, never a normalized
    // guess: the catalog's name when the candidates carried one, otherwise the
    // title the title band actually read (`title_read`, the same field the
    // control's picker names a card with). The engine's normalized title is
    // what the proof was checked against, not a spelling anyone printed, so it
    // is never shown as a card's name; with neither source the row stays
    // unnamed until metadata arrives, and says so.
    const names = new Set(r.choices.map((c) => c.name));
    const name = (names.size === 1 && r.choices[0].name) || r.title_read || null;
    const card = { id: choiceKey(choose.map((c) => c.id)), name };
    hits.push({ ...r, choose, card });
  }
  return hits;
}

// Never use price_trend: the Lab snapshot copies the *other finish* into it
// when only one is quoted. Label the finish offered by the button explicitly.
export function unitPrice(card, foil) {
  if (card.price_currency && card.price_currency !== 'USD') return null;
  const p = Number(foil ? card.price_holofoil : card.price_normal);
  return Number.isFinite(p) && p > 0 ? p : null;
}

export function optionFoil(row, card) {
  if (row.card.id === card.id) return !!row.foil;
  const foil = card.price_holofoil > 0 || card.finishes?.includes('foil');
  return !!foil && (!!row.foil || (!(card.price_normal > 0) && card.price_holofoil > 0));
}

function matches(candidate, card) {
  return card?.id === candidate.id && card.scryfall_id === candidate.scryfall_id && !!card.name &&
    card.set_id === candidate.set_id && String(card.number) === String(candidate.number);
}

const LIMIT = 250; // server.py: both /search and /choices

// The immutable Lab snapshot returns 404 for the *whole batch* if even one
// ID is absent. Isolate misses without substituting search hits or removing
// positions. A single sheet deadline covers every split and response body.
async function lookup(ids, signal) {
  const r = await fetch('/api/cardscan/choices', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
  });
  if (r.status === 404 && ids.length > 1) {
    // Split only a snapshot miss, not e.g. an absent endpoint.
    const error = await r.json().catch(() => null);
    if (error?.error !== 'Printing missing from lab snapshot') return [];
    const mid = Math.floor(ids.length / 2);
    return [...await lookup(ids.slice(0, mid), signal), ...await lookup(ids.slice(mid), signal)];
  }
  if (!r.ok) return [];
  const result = await r.json();
  return result.ok && Array.isArray(result.cards) ? result.cards : [];
}

async function hydrateChoices(choices, signal) {
  const ids = choices.map((c) => c.scryfall_id);
  const byId = new Map();
  for (let i = 0; i < ids.length; i += LIMIT) {
    const batch = await lookup(ids.slice(i, i + LIMIT), signal);
    for (const c of batch) if (c?.id) byId.set(c.id, byId.has(c.id) ? null : c);
  }
  return choices.map((candidate) => {
    const card = byId.get(candidate.id);
    return matches(candidate, card) ? card : { ...candidate, unavailable: true };
  });
}

export async function loadPrintings(row, signal, allForTitle) {
  if (row.choose) {
    if (!row.userPicked) return hydrateChoices(row.choose, signal);
    // The snapshot is immutable: keep all known siblings (including this
    // pick), and retry just the missing positions if a batch was incomplete.
    const missing = row.choose.filter((c) => c.unavailable);
    if (!missing.length) return row.choose;
    const cards = await hydrateChoices(missing, signal).catch(() => missing);
    let i = 0;
    return row.choose.map((c) => (c.unavailable ? cards[i++] : c));
  }
  // Only a proven, already hydrated row lacks a worker candidate list.
  // Use the catalog's exact spelling, never the text supplied by OCR.
  const name = row.card.name;
  const r = await fetch(`/api/search?${new URLSearchParams({ name })}`, { signal });
  const cards = r.ok ? await r.json() : [];
  if (!Array.isArray(cards) || !cards.length) return [];
  if (cards.length < LIMIT) {
    if (!cards.some((c) => matches(row.card, c))) return [];
    return cards.filter((c) => c.name === name && c.id === `mtg-${c.scryfall_id}` && c.scryfall_id && c.set_id && c.number != null);
  }
  // No pagination on the Lab server. The worker's normalized title bucket
  // may also contain unrelated aliases: verify exact names after lookup.
  const candidates = await allForTitle(name);
  if (!candidates.some((c) => c.id === row.card.id)) return [];
  const full = await hydrateChoices(candidates, signal);
  return full.filter((c) => c.unavailable || c.name === name);
}

// A proof can replace an open picker in-place. Check the source again in
// the React state updater, not only when rendering the sheet. Qty edits are OK.
export function sameTarget(row, opened) {
  return !!opened && row.key === opened.key && row.card === opened.card && row.choose === opened.choose;
}

export function pickPrinting(row, opened, card, options) {
  if (!sameTarget(row, opened) || row.pending || row.sent || card.unavailable || !options.includes(card)) return row;
  if (row.choose ? !row.choose.some((c) => matches(c, card)) : row.card.name !== card.name) return row;
  return {
    ...row, card, foil: optionFoil(row, card), userPicked: true, needsChoice: false,
    choose: options, preview: undefined, hit: undefined, guess: undefined, hydrateFailed: false,
  };
}
