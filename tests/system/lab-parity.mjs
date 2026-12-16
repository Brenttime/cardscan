#!/usr/bin/env node
// Lab parity contract test (plan §5 C4): drives the Python `server.py` and the
// Rust `cardscan-lab` service with identical requests and asserts they answer
// identically, so the Rust port can be swapped in without the scanner noticing.
//
// This is a system test: it spawns both servers on loopback, so it needs the
// snapshot catalog, a Python venv with aiohttp, and a built Rust binary. Run it
// on the build host (Brain), not on a laptop:
//
//   .venv/bin/node tests/system/lab-parity.mjs      # or: node tests/system/lab-parity.mjs
//
// Environment overrides: PARITY_ROOT, PARITY_PY, PARITY_RUST, PARITY_PY_PORT,
// PARITY_RS_PORT.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = process.env.PARITY_ROOT ?? ".";
const PY = process.env.PARITY_PY ?? ".venv/bin/python";
const RS = process.env.PARITY_RUST ?? "rust/target-c/debug/cardscan-lab";
const PY_PORT = Number(process.env.PARITY_PY_PORT ?? 5399);
const RS_PORT = Number(process.env.PARITY_RS_PORT ?? 5398);

// A printing confirmed present in snapshot/catalog.db, and one confirmed absent.
const REAL_ID = "0000419b-0bba-4488-8f7a-6194544ce91e";
const FAKE_ID = "00000000-0000-0000-0000-000000000000";

function spawnServer(cmd, args, env) {
  const child = spawn(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (d) => log.push(String(d)));
  child.stderr.on("data", (d) => log.push(String(d)));
  child.log = log;
  return child;
}

async function waitReady(port) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/lab/api/state`);
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  return false;
}

async function call(port, method, path, body) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

// Structural equality that ignores object key order (serde_json sorts keys,
// Python preserves insertion order; the contract is structural, not textual).
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
    return o;
  }
  return v;
}
const jsonEq = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// Search results carry no ORDER BY, so row order is not part of the contract;
// compare the multiset of printing ids instead.
function searchEq(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const ids = (xs) => xs.map((c) => c?.scryfall_id ?? "").sort();
  return JSON.stringify(ids(a)) === JSON.stringify(ids(b));
}

const items251 = Array.from({ length: 251 }, () => ({ scryfallId: FAKE_ID, number: 1 }));

// Each case: name, method, path, body (undefined = none), check kind.
const CASES = [
  ["state empty workspace", "GET", "/lab/api/state", undefined, "json"],
  ["search existing name", "GET", "/api/search?name=Forest", undefined, "search"],
  ["search missing name", "GET", "/api/search?name=ZZZ_NOT_A_CARD_ZZZ", undefined, "json"],
  ["search no name param", "GET", "/api/search", undefined, "json"],
  ["cards valid single", "POST", "/api/cardscan/cards", { results: [{ scryfallId: REAL_ID, number: 1 }] }, "json"],
  ["cards valid no number", "POST", "/api/cardscan/cards", { results: [{ scryfallId: REAL_ID }] }, "json"],
  ["cards empty results", "POST", "/api/cardscan/cards", { results: [] }, "json"],
  ["cards unknown id 404", "POST", "/api/cardscan/cards", { results: [{ scryfallId: FAKE_ID, number: 1 }] }, "json"],
  ["cards missing scryfallId 400", "POST", "/api/cardscan/cards", { results: [{ number: 1 }] }, "status"],
  ["cards results not array 400", "POST", "/api/cardscan/cards", { results: "x" }, "status"],
  ["cards results missing 400", "POST", "/api/cardscan/cards", { other: [] }, "status"],
  ["cards over 250 400", "POST", "/api/cardscan/cards", { results: items251 }, "status"],
  ["cards non-dict body 400", "POST", "/api/cardscan/cards", [1, 2], "status"],
  ["cards malformed json 500", "POST", "/api/cardscan/cards", "not json", "status"],
  ["choices valid single", "POST", "/api/cardscan/choices", { ids: [REAL_ID] }, "json"],
  ["choices unknown id 404", "POST", "/api/cardscan/choices", { ids: [FAKE_ID] }, "json"],
  ["choices ids not array 400", "POST", "/api/cardscan/choices", { ids: "x" }, "status"],
  ["choices malformed json 500", "POST", "/api/cardscan/choices", "not json", "status"],
  ["telemetry valid", "POST", "/api/cardscan/telemetry", { records: [{ a: 1 }] }, "json"],
  ["telemetry empty records", "POST", "/api/cardscan/telemetry", { records: [] }, "json"],
  ["telemetry records not list 400", "POST", "/api/cardscan/telemetry", { records: "x" }, "status"],
  ["telemetry malformed json 400", "POST", "/api/cardscan/telemetry", "not json", "status"],
];

async function startBoth() {
  const py = spawnServer(PY, ["server.py"], { SCANLAB_HOST: "127.0.0.1", SCANLAB_PORT: String(PY_PORT) });
  const rs = spawnServer(RS, [], {
    SCANLAB_ROOT: ROOT,
    SCANLAB_HOST: "127.0.0.1",
    SCANLAB_PORT: String(RS_PORT),
  });
  const [pyUp, rsUp] = await Promise.all([waitReady(PY_PORT), waitReady(RS_PORT)]);
  if (!pyUp || !rsUp) {
    console.error(`server startup failed (py=${pyUp} rs=${rsUp})`);
    console.error("--- python ---\n" + (py.log ?? []).join("").slice(-800));
    console.error("--- rust ---\n" + (rs.log ?? []).join("").slice(-800));
    process.exit(2);
  }
  return { py, rs };
}

async function runCases() {
  let pass = 0;
  let fail = 0;
  const failures = [];
  for (const [name, method, path, body, check] of CASES) {
    const a = await call(PY_PORT, method, path, body);
    const b = await call(RS_PORT, method, path, body);
    let ok = a.status === b.status;
    let detail = "";
    if (ok && check === "json") {
      ok = jsonEq(a.json, b.json);
      if (!ok) detail = `py=${JSON.stringify(a.json).slice(0, 160)} rs=${JSON.stringify(b.json).slice(0, 160)}`;
    } else if (ok && check === "search") {
      ok = searchEq(a.json, b.json);
      if (!ok) detail = `py.len=${a.json?.length} rs.len=${b.json?.length}`;
    }
    if (ok) {
      pass += 1;
      console.log(`PASS  ${name}  [${a.status}]`);
    } else {
      fail += 1;
      failures.push(name);
      console.log(`FAIL  ${name}  py=${a.status} rs=${b.status} ${detail}`);
    }
  }
  return { pass, fail, failures };
}

let srv;
let pass = 0;
let fail = 0;
const failures = [];

try {
  // Phase 1: cold start.
  srv = await startBoth();
  console.log("== phase 1: cold start ==");
  let r = await runCases();
  pass += r.pass;
  fail += r.fail;
  failures.push(...r.failures);

  // Phase 2: restart both services and confirm identical behaviour, i.e. a
  // restart introduces no divergence between the Python and Rust services.
  srv.py.kill("SIGTERM");
  srv.rs.kill("SIGTERM");
  await sleep(400);
  srv = await startBoth();
  console.log("== phase 2: after restart ==");
  r = await runCases();
  pass += r.pass;
  fail += r.fail;
  failures.push(...r.failures.map((n) => `${n} (post-restart)`));
} catch (err) {
  console.error("parity harness error:", err);
  fail += 1;
} finally {
  srv?.py?.kill("SIGTERM");
  srv?.rs?.kill("SIGTERM");
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("failing cases: " + failures.join(", "));
  process.exit(1);
}
