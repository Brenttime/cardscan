/**
 * Emits the tab-separated catalog dump `cardscan_identity::Catalog::parse`
 * reads, from the read-only snapshot index.
 *
 * Usage: node dump-catalog.mjs <scan-index.json.gz> <out.dump>
 *
 * The dump is a hand-off artifact, not a model: it carries exactly what the
 * Rust proof policy needs (names, canonical titles, exclusions, sets, and the
 * printing rows with their physical footers) and nothing about pixels.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const [index_path, out_path] = process.argv.slice(2);
if (!index_path || !out_path) {
  console.error("usage: dump-catalog.mjs <scan-index.json.gz> <out.dump>");
  process.exit(2);
}

const index = JSON.parse(gunzipSync(readFileSync(index_path)).toString("utf8"));
const names = index.names ?? [];
const printings = index.printings ?? [];
const byTitle = index.byTitle ?? {};

const escape = (value) =>
  String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\t/g, "\\t")
    .replace(/\n/g, "\\n");

const lines = ["v\t1"];
for (const name of names) lines.push(`name\t${escape(name)}`);

// Canonical titles: a name that is itself a title is its own canonical.
const titles = new Set(Object.keys(byTitle));
for (const [name_index, canonical] of Object.entries(index.canon ?? {})) {
  const name = names[Number(name_index)];
  if (name !== undefined) lines.push(`canon\t${name_index}\t${escape(canonical)}`);
}

for (const name of index.excluded ?? []) lines.push(`excluded\t${escape(name)}`);
for (const code of index.sets ?? []) lines.push(`set\t${escape(code)}`);

printings.forEach((row, printing_index) => {
  const [uuid, set, number, released, flags] = row;
  lines.push(
    `printing\t${escape(uuid)}\t${escape(set)}\t${escape(number)}\t${escape(released ?? 0)}\t${escape(flags ?? 0)}`
  );
  void printing_index;
});

// byTitle already holds printing indices, so the title rows link directly.
for (const [title, indices] of Object.entries(byTitle)) {
  const rows = indices.filter((position) => Number.isInteger(position));
  lines.push(`title\t${escape(title)}\t${rows.join(",")}`);
}

writeFileSync(out_path, `${lines.join("\n")}\n`);
console.log(
  JSON.stringify({
    names: names.length,
    printings: printings.length,
    titles: titles.size,
    excluded: (index.excluded ?? []).length,
    sets: (index.sets ?? []).length,
    bytes: lines.join("\n").length
  })
);
