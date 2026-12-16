// Catalog dump generation (C lane, plan §3 / C2): the exact line-oriented
// dump format lane B's `Catalog::parse` consumes (rust/identity/src/index.rs),
// produced from the same parsed client index the JS baseline uses
// (shared/clientScan/text.mjs `loadIndex`).
//
// The dump is the ONE catalog the Rust engine proves against; the JS baseline
// keeps using the parsed index it already built. Both come from the same
// snapshot file, so the two engines can never disagree about what exists —
// a disagreement here would be a correctness bug, not a performance one.
//
// Format (rust/identity/src/index.rs):
//   v\t1
//   name\t<name>                          every catalog name, index order
//   canon\t<nameIndex>\t<canonical>       canonical title overrides
//   excluded\t<name>                      names the picker must never offer
//   set\t<code>                          set codes seen in printings
//   printing\t<id>\t<set>\t<num>\t<released>\t<flags>
//   title\t<title>\t<i1,i2,...>           normalized title -> printing indices
//   alias\t<canonical>\t<alias>\t<i>      unique printed aliases
// Escapes inside a field: \\ \t \n (a literal backslash first).

/** Escape one dump field: backslash, tab and newline are the reserved set. */
function esc(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n');
}

/**
 * Build the v1 catalog dump from the raw client index.
 *
 * @param {object} raw - the raw index exactly as `loadIndex` consumes it:
 *   `names` (list), `canon` (dict nameIndex -> canonical), `excluded` (list),
 *   `sets` (list), `printings` (list of [id, set, num, released, flags]),
 *   `byTitle` (dict title -> [printingIndex]), `uniqueAlias`
 *   (dict canonical -> [[alias, printingIndex]]).
 * @returns {string} the dump, newline-terminated.
 * @throws {TypeError} when the raw index is missing a required section — the
 *   dump is never built from a partial index, because a half catalog would
 *   prove half-truths.
 */
export function buildCatalogDump(raw) {
  for (const section of ['names', 'printings']) {
    if (!Array.isArray(raw?.[section])) {
      throw new TypeError(`catalog dump: raw index is missing "${section}"`);
    }
  }
  const lines = ['v\t1'];
  for (const name of raw.names) lines.push(`name\t${esc(name)}`);
  for (const [index, title] of Object.entries(raw.canon ?? {})) {
    lines.push(`canon\t${Number(index)}\t${esc(title)}`);
  }
  for (const name of raw.excluded ?? []) lines.push(`excluded\t${esc(name)}`);
  for (const set of raw.sets ?? []) lines.push(`set\t${esc(set)}`);
  for (const printing of raw.printings) {
    const [id, set, number, released, flags] = printing;
    lines.push(`printing\t${esc(id)}\t${esc(set)}\t${esc(number)}\t${released}\t${flags}`);
  }
  for (const [title, indices] of Object.entries(raw.byTitle ?? {})) {
    lines.push(`title\t${esc(title)}\t${indices.join(',')}`);
  }
  for (const [canonical, aliases] of Object.entries(raw.uniqueAlias ?? {})) {
    for (const [alias, index] of aliases) {
      lines.push(`alias\t${esc(canonical)}\t${esc(alias)}\t${index}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
