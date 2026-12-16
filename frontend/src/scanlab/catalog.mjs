// The v1 wire format is JSON. Keep its large printing table as UTF-8 rather
// than retaining 100k arrays, UUID strings and physical-key objects. The title
// index and proof code still see the original row numbers and ordering.
import { loadIndex, physicalKey } from '../../../shared/clientScan/text.mjs';

const decoder = new TextDecoder();
const marker = new TextEncoder().encode(',"printings":[');

// Fast path for the compact, flat arrays emitted by the index builder. Other
// layouts (pretty JSON, nested fields, ']' in a string, etc.) can always use
// the reference loader. Never return a partial catalog.
function table(bytes) {
  let first = 0;
  for (;;) {
    first = bytes.indexOf(marker[0], first);
    if (first < 0) return null;
    if (marker.every((v, i) => bytes[first + i] === v)) break;
    first++;
  }
  first += marker.length;
  const offsets = [];
  let end = first;
  while (bytes[end] === 91) { // [
    offsets.push(end);
    end = bytes.indexOf(93, end); // ]
    if (end < 0) return null;
    end++;
    if (bytes[end] === 93) break;
    if (bytes[end++] !== 44) return null;
  }
  if (!offsets.length || bytes[end] !== 93) return null;
  offsets.push(end + 1);
  const meta = JSON.parse(decoder.decode(bytes.subarray(0, first)) + decoder.decode(bytes.subarray(end)));
  if (meta.v !== 1 || meta.printings.length) return null;
  return { meta, offsets: Uint32Array.from(offsets) };
}

// Only indexed access and length are used by the reader. Bound decoded rows
// even when a user presents many different cards during a single session.
function column(length, read) {
  return new Proxy({ length }, {
    get(target, key) {
      if (typeof key === 'string') {
        const i = Number(key);
        if (Number.isInteger(i) && i >= 0 && i < length && String(i) === key) return read(i);
      }
      return target[key];
    },
  });
}

function attachRows(ix, bytes, offsets) {
  const cache = new Map();
  function row(i) {
    let hit = cache.get(i);
    if (!hit) {
      const p = JSON.parse(decoder.decode(bytes.subarray(offsets[i], offsets[i + 1] - 1)));
      hit = { p, key: physicalKey(p[1], p[2], ix.setLookup) };
      if (cache.size >= 1024) cache.clear();
      cache.set(i, hit);
    }
    return hit;
  }
  ix.printings = column(offsets.length - 1, i => row(i).p);
  ix.phys = column(offsets.length - 1, i => row(i).key);
}

function compact(bytes, { meta, offsets }) {
  // loadIndex uses printing rows to derive per-set maxima and sheet-only
  // codes. Keep the first slot of each numeric set (insertion order), with
  // its largest number, plus EVERY potential sheet row, in original order.
  const maxima = new Map();
  const sheets = [];
  const bySet = new Map();
  const add = (set, i) => {
    if (!bySet.has(set)) bySet.set(set, []);
    bySet.get(set).push(i);
  };
  const rows = meta.printings;
  for (let start = 0; start < offsets.length - 1; start += 1024) {
    const stop = Math.min(start + 1024, offsets.length - 1);
    const chunk = decoder.decode(bytes.subarray(offsets[start], offsets[stop] - 1));
    const batch = JSON.parse('[' + chunk + ']');
    if (batch.length !== stop - start) return null;
    for (let j = 0; j < batch.length; j++) {
      const p = batch[j], set = p[1], num = p[2];
      if (typeof num !== 'string' || typeof set !== 'string') return null;
      if (/^\d+$/.test(num)) {
        const slot = maxima.get(set);
        if (slot === undefined) { maxima.set(set, rows.length); rows.push(p); }
        else if (Number(num) > Number(rows[slot][2])) rows[slot] = p;
      } else if (num.includes('-')) {
        sheets.push([start + j, rows.length]);
        rows.push(p);
        continue;
      }
      add(set, start + j);
    }
  }
  const ix = loadIndex(meta);
  for (const [i, slot] of sheets) add(ix.phys[slot].set, i);
  rows.length = 0;
  attachRows(ix, bytes, offsets);
  // Regional uniqueness is order independent. Include sheet collisions from
  // other sets, not just printings cataloged under the observed code.
  ix.regionalRows = set => bySet.get(set) || [];
  return ix;
}

export function indexFromBytes(bytes) {
  try {
    const t = table(bytes);
    if (t) {
      const ix = compact(bytes, t);
      if (ix) return ix;
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  return loadIndex(JSON.parse(decoder.decode(bytes)));
}

export async function loadCatalog(gz) {
  // Single gzip member: ISIZE gives us one destination. Avoid Blob's
  // compressed copy and collecting a second copy of all output chunks.
  const size = new DataView(gz.buffer, gz.byteOffset, gz.length).getUint32(gz.length - 4, true);
  const source = new ReadableStream({ start(c) { c.enqueue(gz); c.close(); } });
  const stream = source.pipeThrough(new DecompressionStream('gzip'));
  // Don't speculatively allocate large buffers based on an unverified trailer.
  if (size > 32 * 1024 * 1024) return indexFromBytes(new Uint8Array(await new Response(stream).arrayBuffer()));
  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes.set(value, n);
    n += value.length;
  }
  if (n !== size) throw new Error('Incomplete scan catalog');
  return indexFromBytes(bytes);
}
