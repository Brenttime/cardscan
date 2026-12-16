// Lab tray ownership, separate from the worker's short-lived work tracks.
// Numbers join a result to a box *in this pass*. A retrace or the lone-card
// reader can renumber that box. Neither a title nor a printing identifies it.
import { presenceDecision } from '../utils/fastScan.js';

function positions(out) {
  const { width, height } = out.frame;
  const scale = Math.hypot(width, height);
  const places = new Map();
  for (const { number, box } of out.candidates) {
    if (!box) continue;
    const [x, y, w, h] = box;
    places.set(number, {
      cx: (x + (w - width) / 2) / scale,
      cy: (y + (h - height) / 2) / scale,
      short: Math.min(w, h) / scale,
    });
  }
  return places;
}

// Reserve locations for ALL visible outlines before considering any hits.
// At most one box can claim each previous place. Scale the gate to a card,
// not to the whole image: close neighbours can be small in a wide shot.
function pair(previous, current, turns) {
  const edges = [];
  for (const place of previous) {
    let { cx, cy } = place;
    for (let i = 0; i < turns; i++) [cx, cy] = [-cy, cx];
    for (const [number, p] of current) {
      const distance = Math.hypot(p.cx - cx, p.cy - cy) / Math.min(p.short, place.short);
      if (distance < 0.5) edges.push({ place, number, distance });
    }
  }
  const used = new Set(),
    matches = new Map();
  for (const { place, number } of edges.sort((a, b) => a.distance - b.distance)) {
    if (used.has(place) || matches.has(number)) continue;
    matches.set(number, place);
    used.add(place);
  }
  return matches;
}

function associate(records, out) {
  const previous = new Set(records.map((r) => r.centre));
  const current = positions(out);
  let matches = pair(previous, current, 0);
  // A camera turn can move the entire table in one frame. Require the
  // whole constellation, never a lone displaced title, to support a turn.
  if (!matches.size && previous.size >= 2 && previous.size === current.size) {
    const turns = [1, 2, 3].map((t) => pair(previous, current, t)).filter((m) => m.size === previous.size);
    if (turns.length === 1) matches = turns[0];
  }
  for (const [number, place] of matches) {
    // Reuse the place object shared by this location's commit records. A
    // missed location retains its last position until a confirmed lift.
    Object.assign(place, current.get(number));
    current.set(number, place);
  }
  return current;
}

// hits arrive proof-first. Shutter uses no previous commits; two copies of
// even the exact same printing are distinct, but a region can add only once.
export function planRegions(records, out, hits) {
  const places = associate(records, out);
  const used = new Set(),
    fresh = [],
    fixes = [];
  for (const h of hits) {
    const place = places.get(h.number);
    if (!place || used.has(place)) continue;
    used.add(place);
    const here = records.filter((r) => r.centre === place);
    const d = presenceDecision(here, h, place);
    if (d.action === 'fix') fixes.push([d.rec, h]);
    if (d.action === 'add' && !here.some((r) => r.cardId === h.card.id)) fresh.push(h);
  }
  return { places, fresh, fixes };
}
