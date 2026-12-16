#!/usr/bin/env node
// Lab parity — optional TLS transport (plan §5 C4).
//
// Differential parity for the `SCANLAB_TLS=1` path: `server.py` and the Rust
// `cardscan-lab` service both serve the lab API over HTTPS with a throwaway
// self-signed certificate, and must answer identically. This closes the TLS gap
// left by `lab-parity-routes.mjs` (which runs over plain HTTP) — the rustls
// (ring) listener in `rust/lab/src/tls.rs` is exercised here at runtime for the
// first time, against the Python control on the same machine.
//
// `lab.py` is also driven over TLS: it selects `https` and an unverified SSL
// context when `SCANLAB_TLS=1`, exactly as the lab harness would.
//
// System test: needs the snapshot catalog, a Python venv with aiohttp, a built
// Rust binary, and `openssl` on PATH (to mint the lab certificate). Run it on
// the build host (Brain):
//
//   PARITY_RUST=rust/target-lab/debug/cardscan-lab \
//     node tests/system/lab-parity-tls.mjs
//
// Env overrides: PARITY_ROOT, PARITY_PY, PARITY_RUST, PARITY_PY_PORT,
// PARITY_RS_PORT, PARITY_TMP.
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(process.env.PARITY_ROOT ?? ".");
const PY = process.env.PARITY_PY ?? ".venv/bin/python";
const RS = process.env.PARITY_RUST ?? "rust/target-lab/debug/cardscan-lab";
const PY_PORT = Number(process.env.PARITY_PY_PORT ?? 18614);
const RS_PORT = Number(process.env.PARITY_RS_PORT ?? 18615);
const TMP_BASE = process.env.PARITY_TMP ?? os.tmpdir();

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
  const base = fs.mkdtempSync(path.join(TMP_BASE, `parity-tls-${name}-`));
  fs.mkdirSync(path.join(base, "workspace"), { recursive: true });
  for (const d of ["static", "snapshot", "app"]) {
    const src = path.join(ROOT, d);
    if (fs.existsSync(src)) copyInto(src, path.join(base, d));
  }
  // Mint a throwaway self-signed cert so SCANLAB_TLS=1 has something to load.
  // Both controls accept any PEM the lab emits: aiohttp via load_cert_chain and
  // the Rust rustls loader via its PKCS#8 / PKCS#1 / SEC1 fallback chain.
  const certs = path.join(base, "certs");
  fs.mkdirSync(certs, { recursive: true });
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048",
    "-keyout", path.join(certs, "key.pem"),
    "-out", path.join(certs, "cert.pem"),
    "-nodes", "-days", "1", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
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

// ---------------------------------------------------------------- TLS requests

// node:https with rejectUnauthorized=false: the lab certificate is self-signed
// and intentionally untrusted, mirroring lab.py's unverified context.
function tlsReq(port, method, p, body) {
  return new Promise((resolve, reject) => {
    let data;
    if (body !== undefined) {
      data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    }
    const headers = {};
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(data.length);
    }
    const r = https.request(
      { host: "127.0.0.1", port, method, path: p, rejectUnauthorized: false, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json, bytes: buf.length });
        });
      },
    );
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}

async function waitReady(port) {
  for (let i = 0; i < 200; i += 1) {
    try {
      const r = await tlsReq(port, "GET", "/lab/api/state");
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  return false;
}

// ---------------------------------------------------------------- canonicalize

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

// A trimmed run lifecycle over TLS: start -> get -> expected -> stop -> restart.
async function tlsLifecycle(port) {
  const out = { tag: port };
  const start = await tlsReq(port, "POST", "/lab/api/run/start", { name: "tls-run" });
  out.startStatus = start.status;
  const rid = start.json?.id;
  out.ridShape = typeof rid === "string" && /^\d{8}-\d{6}-tls-run$/.test(rid);
  out.startActive = rid;

  const get = await tlsReq(port, "GET", `/lab/api/run/${rid}`);
  out.getStatus = get.status;
  out.getKeys = get.json ? Object.keys(get.json).sort() : null;
  out.getMetaName = get.json?.meta?.name;

  const exp = await tlsReq(port, "PUT", `/lab/api/run/${rid}/expected`, { body: { text: "Black Lotus" } });
  out.expStatus = exp.status;

  const get2 = await tlsReq(port, "GET", `/lab/api/run/${rid}`);
  out.expectedAfter = get2.json?.expected;

  const stop = await tlsReq(port, "POST", "/lab/api/run/stop");
  out.stopStatus = stop.status;
  out.stopActive = stop.json?.stopped;

  const start2 = await tlsReq(port, "POST", "/lab/api/run/start", { name: "tls-restart" });
  out.restartRidShape = typeof start2.json?.id === "string"
    && /^\d{8}-\d{6}-tls-restart$/.test(start2.json?.id ?? "");
  await tlsReq(port, "POST", "/lab/api/run/stop");
  return out;
}

function lifecycleEq(a, b) {
  const ka = { ...a };
  const kb = { ...b };
  delete ka.tag;
  delete kb.tag;
  const ridA = a.startActive;
  const ridB = b.startActive;
  for (const k of Object.keys(ka)) {
    if (typeof ka[k] === "string" && ridA) ka[k] = ka[k].split(ridA).join("<RID>");
    if (typeof kb[k] === "string" && ridB) kb[k] = kb[k].split(ridB).join("<RID>");
  }
  ka.startActive = ka.stopActive = "<X>";
  kb.startActive = kb.stopActive = "<X>";
  return JSON.stringify(canon(ka)) === JSON.stringify(canon(kb));
}

function runLabPyStatus(port) {
  // lab.py status is pure HTTPS when SCANLAB_TLS=1 (unverified context), so it
  // reaches either control over the self-signed lab certificate.
  try {
    return execFileSync(PY, [path.join(ROOT, "lab.py"), "status"], {
      env: { ...process.env, SCANLAB_PORT: String(port), SCANLAB_TLS: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    return `ERR:${e.message}`;
  }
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
    SCANLAB_TLS: "1",
  });
  rs = spawnServer(RS, [], {
    SCANLAB_ROOT: rsBase,
    SCANLAB_HOST: "127.0.0.1",
    SCANLAB_PORT: String(RS_PORT),
    SCANLAB_TLS: "1",
  });

  const [pyUp, rsUp] = await Promise.all([waitReady(PY_PORT), waitReady(RS_PORT)]);
  if (!pyUp || !rsUp) {
    console.error(`TLS startup failed (py=${pyUp} rs=${rsUp})`);
    console.error("--- python ---\n" + (py.log ?? []).join("").slice(-1200));
    console.error("--- rust ---\n" + (rs.log ?? []).join("").slice(-1200));
    process.exit(2);
  }

  console.log("== parity: TLS state ==");
  const sa = await tlsReq(PY_PORT, "GET", "/lab/api/state");
  const sb = await tlsReq(RS_PORT, "GET", "/lab/api/state");
  record(sa.status === 200 && sb.status === 200 && jsonEq(sa.json, sb.json),
    "state parity over TLS", `py=${sa.status} rs=${sb.status} py=${sa.text.slice(0, 80)} rs=${sb.text.slice(0, 80)}`);

  console.log("== parity: TLS redirect ==");
  const ra = await tlsReq(PY_PORT, "GET", "/lab");
  const rb = await tlsReq(RS_PORT, "GET", "/lab");
  record(ra.status === 302 && rb.status === 302
    && ra.headers.location === rb.headers.location,
    "lab redirect 302 over TLS", `py=${ra.status}/${ra.headers.location} rs=${rb.status}/${rb.headers.location}`);

  console.log("== parity: TLS run lifecycle ==");
  const la = await tlsLifecycle(PY_PORT);
  const lb = await tlsLifecycle(RS_PORT);
  record(lifecycleEq(la, lb), "run lifecycle parity over TLS",
    `py=${JSON.stringify(la)} rs=${JSON.stringify(lb)}`);

  console.log("== parity: lab.py over TLS ==");
  const ca = runLabPyStatus(PY_PORT);
  const cb = runLabPyStatus(RS_PORT);
  record(ca.trim() === cb.trim() && ca.includes("active: None"),
    "lab.py status parity over TLS", `py=${ca.trim()} rs=${cb.trim()}`);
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
