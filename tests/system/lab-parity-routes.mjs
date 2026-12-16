#!/usr/bin/env node
// Lab parity — full surface (plan §5 C4).
//
// Drives the Python `server.py` control and the Rust `cardscan-lab` service
// with identical requests against **separate isolated fresh temp workspaces**,
// and asserts they answer identically. Unlike `lab-parity.mjs` (which reuses a
// shared checkout workspace), every run gets two pristine workspaces so the
// mutable run tree never collides and a cold start is genuinely cold.
//
// Covers: catalog routes, static/app serving with MIME + COOP/COEP/CORP +
// cache headers, model bytes, the run lifecycle (start/history/expected/
// stop/restart), SSE, events, explicit snapshots, chat, controlled rebuild,
// redirect/404/405 behaviour, and `lab.py` CLI compatibility.
//
// System test: needs the snapshot catalog, a Python venv with aiohttp, a built
// Rust binary, and (for the rebuild case) nothing external — the rebuild route
// is exercised against a deterministic stub `build.sh` so the test never shells
// out to the real frontend toolchain. Run it on the build host (Brain):
//
//   PARITY_RUST=rust/target-lab/debug/cardscan-lab \
//     node tests/system/lab-parity-routes.mjs
//
// Env overrides: PARITY_ROOT, PARITY_PY, PARITY_RUST, PARITY_PY_PORT,
// PARITY_RS_PORT, PARITY_TMP.
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(process.env.PARITY_ROOT ?? ".");
const PY = process.env.PARITY_PY ?? ".venv/bin/python";
const RS = process.env.PARITY_RUST ?? "rust/target-lab/debug/cardscan-lab";
const PY_PORT = Number(process.env.PARITY_PY_PORT ?? 18614);
const RS_PORT = Number(process.env.PARITY_RS_PORT ?? 18615);
const TMP_BASE = process.env.PARITY_TMP ?? os.tmpdir();

// A printing confirmed present in snapshot/catalog.db, and one confirmed absent.
const REAL_ID = "0000419b-0bba-4488-8f7a-6194544ce91e";
const FAKE_ID = "00000000-0000-0000-0000-000000000000";

const ISO_TS = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const RUN_STAMP = /\d{8}-\d{6}-/g;

// ---------------------------------------------------------------- workspaces

function copyInto(src, dst) {
  // Hardlink when possible (fast, same filesystem), else copy. The inputs are
  // read-only lab snapshots, so a hardlink is behaviourally identical.
  try {
    execFileSync("cp", ["-al", src, dst], { stdio: "ignore" });
  } catch {
    execFileSync("cp", ["-r", src, dst], { stdio: "ignore" });
  }
}

function makeWorkspace(name) {
  const base = fs.mkdtempSync(path.join(TMP_BASE, `parity-${name}-`));
  fs.mkdirSync(path.join(base, "workspace"), { recursive: true });
  for (const d of ["static", "snapshot", "app"]) {
    const src = path.join(ROOT, d);
    if (fs.existsSync(src)) copyInto(src, path.join(base, d));
  }
  // Deterministic stub build.sh so the controlled-rebuild route is exercised
  // without invoking the real (slow, side-effecting) frontend toolchain.
  const stub = path.join(base, "build.sh");
  fs.writeFileSync(stub, '#!/usr/bin/env bash\necho "stub build ok"\nexit 0\n');
  fs.chmodSync(stub, 0o755);
  return base;
}

// ---------------------------------------------------------------- servers

function spawnServer(cmd, args, env) {
  const child = spawn(cmd, args, {
    cwd: env.SCANLAB_ROOT ?? ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  child.stdout.on("data", (d) => log.push(String(d)));
  child.stderr.on("data", (d) => log.push(String(d)));
  child.log = log;
  return child;
}

async function waitReady(port, scheme = "http") {
  for (let i = 0; i < 160; i += 1) {
    try {
      const r = await fetch(`${scheme}://127.0.0.1:${port}/lab/api/state`, {
        // @ts-expect-error node accepts this for self-signed lab TLS.
        dispatcher: undefined,
      });
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  return false;
}

// ---------------------------------------------------------------- requests

async function req(port, method, p, opts = {}) {
  const init = { method, redirect: "manual" };
  const headers = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) {
    headers["content-type"] ??= "application/json";
    init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  init.headers = headers;
  const res = await fetch(`http://127.0.0.1:${port}${p}`, init);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json, bytes: buf.length };
}

// Structural equality ignoring object key order, ISO timestamps and run-id
// stamps (serde_json sorts keys; Python preserves insertion order; ids and
// clocks are per-server, so they are not part of the behavioural contract).
function canon(v, rid) {
  if (Array.isArray(v)) return v.map((x) => canon(x, rid));
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k], rid);
    return o;
  }
  if (typeof v === "string") {
    let s = v;
    if (rid) s = s.split(rid).join("<RID>");
    s = s.replace(ISO_TS, "<TS>").replace(RUN_STAMP, "<STAMP>-");
    return s;
  }
  return v;
}
const jsonEq = (a, b, rid) =>
  JSON.stringify(canon(a, rid)) === JSON.stringify(canon(b, rid));

// Search results carry no ORDER BY, so row order is not part of the contract.
function searchEq(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const ids = (xs) => xs.map((c) => c?.scryfall_id ?? c?.id ?? "").sort();
  return JSON.stringify(ids(a)) === JSON.stringify(ids(b));
}

// ---------------------------------------------------------------- cases

const items251 = Array.from({ length: 251 }, () => ({ scryfallId: FAKE_ID, number: 1 }));

const CASES = [
  ["state empty workspace", "GET", "/lab/api/state", undefined, "json"],
  ["search existing name", "GET", "/api/search?name=Forest", undefined, "search"],
  ["search missing name", "GET", "/api/search?name=ZZZ_NOT_A_CARD_ZZZ", undefined, "json"],
  ["search no name param", "GET", "/api/search", undefined, "json"],
  ["cards valid single", "POST", "/api/cardscan/cards", { results: [{ scryfallId: REAL_ID, number: 1 }] }, "json"],
  ["cards unknown id 404", "POST", "/api/cardscan/cards", { results: [{ scryfallId: FAKE_ID, number: 1 }] }, "json"],
  ["cards missing scryfallId 400", "POST", "/api/cardscan/cards", { results: [{ number: 1 }] }, "status"],
  ["cards results not array 400", "POST", "/api/cardscan/cards", { results: "x" }, "status"],
  ["cards over 250 400", "POST", "/api/cardscan/cards", { results: items251 }, "status"],
  ["cards non-dict body 400", "POST", "/api/cardscan/cards", [1, 2], "status"],
  ["cards malformed json 500", "POST", "/api/cardscan/cards", "not json", "status"],
  ["choices valid single", "POST", "/api/cardscan/choices", { ids: [REAL_ID] }, "json"],
  ["choices unknown id 404", "POST", "/api/cardscan/choices", { ids: [FAKE_ID] }, "json"],
  ["choices ids not array 400", "POST", "/api/cardscan/choices", { ids: "x" }, "status"],
  ["choices malformed json 500", "POST", "/api/cardscan/choices", "not json", "status"],
  ["telemetry valid", "POST", "/api/cardscan/telemetry", { records: [{ a: 1 }] }, "json"],
  ["telemetry records not list 400", "POST", "/api/cardscan/telemetry", { records: "x" }, "status"],
  ["telemetry malformed json 400", "POST", "/api/cardscan/telemetry", "not json", "status"],
  ["lab redirect 302", "GET", "/lab", undefined, "redirect"],
  ["event bad kind 400", "POST", "/lab/api/event", { kind: "bogus" }, "status"],
  ["chat empty", "GET", "/lab/api/chat", undefined, "json"],
  ["snapshot no active run 409", "POST", "/lab/api/snapshot", "jpegbytes", "status"],
  ["run get bogus rid 404", "GET", "/lab/api/run/no-such-run", undefined, "status"],
  ["run stop with no run", "POST", "/lab/api/run/stop", undefined, "json"],
];

let pass = 0;
let fail = 0;
const failures = [];

function record(ok, name, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`FAIL  ${name}  ${detail}`);
  }
}

async function runCases(pyPort, rsPort) {
  for (const [name, method, p, body, check] of CASES) {
    const a = await req(pyPort, method, p, { body });
    const b = await req(rsPort, method, p, { body });
    let ok = a.status === b.status;
    let detail = `py=${a.status} rs=${b.status}`;
    if (ok && check === "json") {
      ok = jsonEq(a.json, b.json);
      if (!ok) detail += ` py=${JSON.stringify(a.json).slice(0, 120)} rs=${JSON.stringify(b.json).slice(0, 120)}`;
    } else if (ok && check === "search") {
      ok = searchEq(a.json, b.json);
      if (!ok) detail += ` py.len=${a.json?.length} rs.len=${b.json?.length}`;
    } else if (ok && check === "redirect") {
      ok = a.headers.get("location") === b.headers.get("location")
        && a.headers.get("location") === "/lab/";
      if (!ok) detail += ` py.loc=${a.headers.get("location")} rs.loc=${b.headers.get("location")}`;
    }
    record(ok, name, detail);
  }
}

// Static/app serving + headers, compared per server then cross-checked.
const HEADER_SET = [
  "content-type",
  "cache-control",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
];

function headerSnapshot(r) {
  const o = {};
  for (const h of HEADER_SET) o[h] = r.headers.get(h) ?? null;
  return o;
}

async function runStaticCases(pyPort, rsPort) {
  const appExists = fs.existsSync(path.join(ROOT, "app"));
  const staticFiles = ["/lab/", "/lab/lab.js", "/lab/index.html"];
  for (const p of staticFiles) {
    const a = await req(pyPort, "GET", p);
    const b = await req(rsPort, "GET", p);
    const ok = a.status === b.status && a.status === 200
      && JSON.stringify(headerSnapshot(a)) === JSON.stringify(headerSnapshot(b));
    record(ok, `static ${p}`, `py=${a.status} rs=${b.status} `
      + `pyH=${JSON.stringify(headerSnapshot(a))} rsH=${JSON.stringify(headerSnapshot(b))}`);
  }

  // Scanner app (only when the frontend has been built into app/).
  if (appExists) {
    for (const p of ["/", "/scanlab.html"]) {
      const a = await req(pyPort, "GET", p);
      const b = await req(rsPort, "GET", p);
      const ok = a.status === b.status && a.status === 200
        && JSON.stringify(headerSnapshot(a)) === JSON.stringify(headerSnapshot(b));
      record(ok, `app ${p}`, `py=${a.status} rs=${b.status}`);
    }
    // A fingerprinted asset must be immutable; pick one from app/assets.
    const assetsDir = path.join(ROOT, "app", "assets");
    const asset = fs.existsSync(assetsDir)
      ? fs.readdirSync(assetsDir).find((f) => f.endsWith(".js"))
      : undefined;
    if (asset) {
      const p = `/assets/${asset}`;
      const a = await req(pyPort, "GET", p);
      const b = await req(rsPort, "GET", p);
      const ok = a.status === 200 && b.status === 200
        && a.headers.get("cache-control") === "public, max-age=31536000, immutable"
        && b.headers.get("cache-control") === "public, max-age=31536000, immutable";
      record(ok, `asset immutable ${p}`, `pyCC=${a.headers.get("cache-control")} rsCC=${b.headers.get("cache-control")}`);
    }
  }

  // Model bytes served from the snapshot.
  for (const p of ["/scan-assets/manifest.json", "/models/cornelius.onnx"]) {
    const a = await req(pyPort, "GET", p);
    const b = await req(rsPort, "GET", p);
    const ok = a.status === b.status && a.status === 200 && a.bytes === b.bytes
      && a.headers.get("content-type") === b.headers.get("content-type");
    record(ok, `model ${p}`, `py=${a.status}/${a.bytes}b rs=${b.status}/${b.bytes}b`);
  }

  // A missing lab file is a 404 on both.
  const a = await req(pyPort, "GET", "/lab/does-not-exist.js");
  const b = await req(rsPort, "GET", "/lab/does-not-exist.js");
  record(a.status === b.status && a.status === 404, "static missing 404", `py=${a.status} rs=${b.status}`);

  // A non-GET on a GET-only API route is rejected identically.
  const c = await req(pyPort, "POST", "/lab/api/state");
  const d = await req(rsPort, "POST", "/lab/api/state");
  record(c.status === d.status, "state POST rejected", `py=${c.status} rs=${d.status}`);
}

// ---------------------------------------------------------------- lifecycle

async function lifecycle(port, tag) {
  const out = { tag };
  const start = await req(port, "POST", "/lab/api/run/start", {
    body: { name: "parity run", goal: "verify", expected: "Forest" },
  });
  out.startStatus = start.status;
  const rid = start.json?.id;
  out.ridShape = typeof rid === "string" && /^\d{8}-\d{6}-parity-run$/.test(rid);
  out.startActive = rid;

  const state = await req(port, "GET", "/lab/api/state");
  out.stateActive = state.json?.active;
  out.stateHasRun = Array.isArray(state.json?.runs)
    && state.json.runs.some((r) => r.id === rid);

  const get = await req(port, "GET", `/lab/api/run/${rid}`);
  out.getStatus = get.status;
  out.getKeys = get.json ? Object.keys(get.json).sort() : null;
  out.getMetaName = get.json?.meta?.name;
  out.getExpected = get.json?.expected;

  const exp = await req(port, "PUT", `/lab/api/run/${rid}/expected`, { body: { text: "Black Lotus" } });
  out.expStatus = exp.status;
  out.expJson = exp.json;

  const get2 = await req(port, "GET", `/lab/api/run/${rid}`);
  out.expectedAfter = get2.json?.expected;

  const ev = await req(port, "POST", "/lab/api/event", {
    body: { kind: "chat", by: "totoro", text: "hello", label: "greet" },
  });
  out.evStatus = ev.status;
  out.evKind = ev.json?.kind;
  out.evBy = ev.json?.by;
  out.evText = ev.json?.text;
  out.evLabel = ev.json?.label;
  out.evHasT = typeof ev.json?.t === "string";

  const chat = await req(port, "GET", "/lab/api/chat");
  out.chatStatus = chat.status;
  out.chatLen = Array.isArray(chat.json) ? chat.json.length : null;

  // A tiny JPEG-ish body for the explicit snapshot.
  const snap = await req(port, "POST", "/lab/api/snapshot?auto=1&w=640&h=480", {
    body: Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00]),
  });
  out.snapStatus = snap.status;
  out.snapKind = snap.json?.kind;
  out.snapFile = typeof snap.json?.file === "string" && /^snap-\d+\.jpg$/.test(snap.json?.file ?? "");
  out.snapAuto = snap.json?.auto;
  out.snapW = snap.json?.w;
  out.snapH = snap.json?.h;

  if (out.snapFile) {
    const frame = await req(port, "GET", `/lab/api/run/${rid}/frames/${snap.json.file}`);
    out.frameStatus = frame.status;
    out.frameBytes = frame.bytes;
  }

  const stop = await req(port, "POST", "/lab/api/run/stop");
  out.stopStatus = stop.status;
  out.stopActive = stop.json?.stopped;

  const state2 = await req(port, "GET", "/lab/api/state");
  out.stateAfterStop = state2.json?.active;

  // Restart: a second run must start cleanly after the first stopped.
  const start2 = await req(port, "POST", "/lab/api/run/start", { body: { name: "restart" } });
  out.restartStatus = start2.status;
  out.restartRidShape = typeof start2.json?.id === "string"
    && /^\d{8}-\d{6}-restart$/.test(start2.json?.id ?? "");
  const stop2 = await req(port, "POST", "/lab/api/run/stop");
  out.restartStop = stop2.json?.stopped;

  return out;
}

function lifecycleEq(a, b) {
  // Compare everything except the raw rid / stop echo (per-server ids).
  const ka = { ...a };
  const kb = { ...b };
  delete ka.tag;
  delete kb.tag;
  const ridA = a.startActive;
  const ridB = b.startActive;
  // Normalise id-bearing fields.
  for (const k of Object.keys(ka)) {
    if (typeof ka[k] === "string" && ridA) ka[k] = ka[k].split(ridA).join("<RID>");
    if (typeof kb[k] === "string" && ridB) kb[k] = kb[k].split(ridB).join("<RID>");
  }
  ka.startActive = ka.stopActive = ka.restartStop = ka.stateActive = "<X>";
  kb.startActive = kb.stopActive = kb.restartStop = kb.stateActive = "<X>";
  if (a.stateActive) ka.stateActive = "<RUN>";
  if (b.stateActive) kb.stateActive = "<RUN>";
  return JSON.stringify(canon(ka)) === JSON.stringify(canon(kb));
}

// ---------------------------------------------------------------- SSE

function sseProbe(port, triggerAfterMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const r = http.get(
      { host: "127.0.0.1", port, path: "/lab/api/stream", headers: { accept: "text/event-stream" } },
      (res) => {
        const headers = res.headers;
        res.on("data", (d) => chunks.push(Buffer.from(d)));
        const finish = () => {
          if (settled) return;
          settled = true;
          r.destroy();
          resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString("utf8") });
        };
        if (triggerAfterMs > 0) setTimeout(() => trigger().catch(() => {}), triggerAfterMs);
        setTimeout(finish, triggerAfterMs > 0 ? 1800 : 600);
      },
    );
    r.on("error", (e) => {
      if (settled) return;
      settled = true;
      resolve({ error: String(e) });
    });
    const trigger = async () => {
      await fetch(`http://127.0.0.1:${port}/lab/api/run/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "sse" }),
      });
    };
  });
}

async function runSse(pyPort, rsPort) {
  // Greeting + headers only.
  const a = await sseProbe(pyPort, 0);
  const b = await sseProbe(rsPort, 0);
  const okHeaders = !a.error && !b.error
    && a.status === 200 && b.status === 200
    && a.headers["content-type"] === "text/event-stream"
    && b.headers["content-type"] === "text/event-stream"
    && a.headers["cache-control"] === "no-cache"
    && b.headers["cache-control"] === "no-cache"
    && a.headers["x-accel-buffering"] === "no"
    && b.headers["x-accel-buffering"] === "no"
    && a.body.startsWith(": hi\n\n") && b.body.startsWith(": hi\n\n");
  record(okHeaders, "sse greeting + headers",
    `a.err=${a.error} b.err=${b.error} a.body=${JSON.stringify((a.body ?? "").slice(0, 20))} b.body=${JSON.stringify((b.body ?? "").slice(0, 20))}`);

  // A broadcast triggered on the server must arrive as a data: line.
  const c = await sseProbe(pyPort, 250);
  const d = await sseProbe(rsPort, 250);
  const okBroadcast = !c.error && !d.error
    && /data: /.test(c.body) && /data: /.test(d.body);
  record(okBroadcast, "sse broadcast after trigger",
    `a.err=${c.error} b.err=${d.error} a.hasData=${/data: /.test(c.body)} b.hasData=${/data: /.test(d.body)}`);
  // Clean up the runs the SSE triggers started.
  await req(pyPort, "POST", "/lab/api/run/stop");
  await req(rsPort, "POST", "/lab/api/run/stop");
}

// ---------------------------------------------------------------- rebuild

async function runBuild(pyPort, rsPort) {
  const a = await req(pyPort, "POST", "/lab/api/build");
  const b = await req(rsPort, "POST", "/lab/api/build");
  const ok = a.status === b.status && a.status === 200
    && a.json?.ok === b.json?.ok && a.json?.ok === true
    && a.json?.log === b.json?.log;
  record(ok, "controlled rebuild (stub)", `py=${JSON.stringify(a.json)} rs=${JSON.stringify(b.json)}`);
}

// ---------------------------------------------------------------- CLI compat

function runLabPy(port, args) {
  // lab.py derives BASE from SCANLAB_PORT and reads its run tree from its own
  // ROOT, so point it at the matching workspace by running the repo copy with
  // SCANLAB_PORT set; `status`/`say` only need the HTTP API.
  try {
    const out = execFileSync(PY, [path.join(ROOT, "lab.py"), ...args], {
      env: { ...process.env, SCANLAB_PORT: String(port) },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out;
  } catch (e) {
    return `ERR:${e.message}`;
  }
}

function runCli(pyPort, rsPort) {
  // `status` is pure HTTP: with no active run it prints "active: None" on both
  // servers, so the output must match byte for byte.
  const sa = runLabPy(pyPort, ["status"]);
  const sb = runLabPy(rsPort, ["status"]);
  record(sa.trim() === sb.trim() && sa.includes("active: None"),
    "lab.py status parity", `py=${sa.trim()} rs=${sb.trim()}`);

  // `say` posts a chat event and prints the returned event dict. The timestamp
  // and the key order are out of contract (serde_json sorts keys; Python
  // preserves insertion order), so assert lab.py drove both servers to a
  // well-formed chat event rather than comparing bytes.
  const a = runLabPy(pyPort, ["say", "cli", "probe"]);
  const b = runLabPy(rsPort, ["say", "cli", "probe"]);
  const fieldsOk = (s) => !s.startsWith("ERR:")
    && s.includes("'kind': 'chat'") && s.includes("'by': 'totoro'")
    && s.includes("'text': 'cli probe'");
  record(fieldsOk(a) && fieldsOk(b), "lab.py say parity",
    `py=${a.slice(0, 140)} rs=${b.slice(0, 140)}`);
}

// ---------------------------------------------------------------- main

const bases = [];
let py;
let rs;

try {
  const pyBase = makeWorkspace("py");
  const rsBase = makeWorkspace("rs");
  bases.push(pyBase, rsBase);
  // server.py resolves ROOT from __file__, so the copied script defines the
  // workspace; the Rust binary is pointed at its base via SCANLAB_ROOT.
  fs.copyFileSync(path.join(ROOT, "server.py"), path.join(pyBase, "server.py"));

  py = spawnServer(PY, [path.join(pyBase, "server.py")], {
    SCANLAB_HOST: "127.0.0.1",
    SCANLAB_PORT: String(PY_PORT),
  });
  rs = spawnServer(RS, [], {
    SCANLAB_ROOT: rsBase,
    SCANLAB_HOST: "127.0.0.1",
    SCANLAB_PORT: String(RS_PORT),
  });

  const [pyUp, rsUp] = await Promise.all([waitReady(PY_PORT), waitReady(RS_PORT)]);
  if (!pyUp || !rsUp) {
    console.error(`server startup failed (py=${pyUp} rs=${rsUp})`);
    console.error("--- python ---\n" + (py.log ?? []).join("").slice(-1200));
    console.error("--- rust ---\n" + (rs.log ?? []).join("").slice(-1200));
    process.exit(2);
  }

  console.log("== parity: catalog + routing ==");
  await runCases(PY_PORT, RS_PORT);
  console.log("== parity: static / app / model serving ==");
  await runStaticCases(PY_PORT, RS_PORT);
  console.log("== parity: run lifecycle ==");
  const la = await lifecycle(PY_PORT, "py");
  const lb = await lifecycle(RS_PORT, "rs");
  record(lifecycleEq(la, lb), "run lifecycle parity",
    `py=${JSON.stringify(la)} rs=${JSON.stringify(lb)}`);
  console.log("== parity: SSE ==");
  await runSse(PY_PORT, RS_PORT);
  console.log("== parity: controlled rebuild ==");
  await runBuild(PY_PORT, RS_PORT);
  console.log("== parity: lab.py CLI ==");
  runCli(PY_PORT, RS_PORT);
} catch (err) {
  console.error("parity harness error:", err);
  fail += 1;
} finally {
  py?.kill("SIGTERM");
  rs?.kill("SIGTERM");
  for (const b of bases) {
    try {
      fs.rmSync(b, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("failing cases: " + failures.join(", "));
  process.exit(1);
}
