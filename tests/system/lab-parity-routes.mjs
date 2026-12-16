#!/usr/bin/env node
// Lab parity — full surface (plan §5 C4).
//
// Drives the Python `server.py` control and the Rust `cardscan-lab` service with
// identical requests against **separate isolated fresh workspaces**, and asserts
// they answer identically. Every run gets two pristine workspaces so the
// mutable run tree never collides and a cold start is genuinely cold.
//
// Covers: catalog routes, static/app serving with MIME + COOP/COEP/CORP + cache
// headers, model bytes, the run lifecycle (start/history/expected/stop/restart),
// SSE, events, explicit snapshots, chat, the controlled rebuild route (stub and
// the real Vite toolchain in an isolated checkout), redirect/404/405 behaviour,
// the on-disk run tree, and the `lab.py` CLI (`status`, `say`, `report`, `tail`).
//
// System test: needs the snapshot catalog, a Python venv with aiohttp and a
// built Rust binary. Run it on the build host (Brain):
//
//   PARITY_RUST=rust/target-lab/debug/cardscan-lab \
//     node tests/system/lab-parity-routes.mjs
//
// Env overrides: PARITY_ROOT, PARITY_PY, PARITY_RUST, PARITY_PY_PORT,
// PARITY_RS_PORT, PARITY_BUILD_PY_PORT, PARITY_BUILD_RS_PORT, PARITY_TMP,
// PARITY_HOST. Exit codes: 0 every rule passed, 1 a parity rule failed,
// 2 a controlled server failed to start, 3 setup refused the run, 4 a listener
// survived teardown (see lab-parity-harness.mjs).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  EXIT_ASSERTION,
  EXIT_LEAK,
  EXIT_OK,
  EXIT_SETUP,
  EXIT_STARTUP,
  LabParitySetupError,
  assertPortsFree,
  awaitServer,
  canon,
  checkOwnership,
  childLogText,
  createReporter,
  installOwnershipSentinel,
  jsonEq,
  labEnv,
  resolveSettings,
  shutdownRun,
  spawnLabProcess,
  tmpBase,
} from "./lab-parity-harness.mjs";
import {
  httpRequester,
  makeIsolatedWorkspace,
  placeBuildInputs,
  placeLabPyCopy,
  placePythonControl,
  placeStubBuildScript,
  realBuildAvailable,
  removeWorkspaces,
  searchEq,
} from "./lab-parity-workspaces.mjs";

// A printing confirmed present in snapshot/catalog.db, and one confirmed absent.
const REAL_ID = "0000419b-0bba-4488-8f7a-6194544ce91e";
const FAKE_ID = "00000000-0000-0000-0000-000000000000";

const settings = resolveSettings(process.env, { pyPort: 18614, rsPort: 18615 });
const read = httpRequester(settings.host);
const reporter = createReporter();

/** The real-rebuild pair runs on its own ports so the fast pair stays untouched. */
const BUILD_PORTS = {
  py: Number(process.env.PARITY_BUILD_PY_PORT ?? settings.pyPort + 2),
  rs: Number(process.env.PARITY_BUILD_RS_PORT ?? settings.rsPort + 2),
};

const CASES = [
  ["state empty workspace", "GET", "/lab/api/state", undefined, "json"],
  ["search existing name", "GET", "/api/search?name=Forest", undefined, "search"],
  ["search missing name", "GET", "/api/search?name=ZZZ_NOT_A_CARD_ZZZ", undefined, "json"],
  ["search no name param", "GET", "/api/search", undefined, "json"],
  ["cards valid single", "POST", "/api/cardscan/cards", { results: [{ scryfallId: REAL_ID, number: 1 }] }, "json"],
  ["cards unknown id 404", "POST", "/api/cardscan/cards", { results: [{ scryfallId: FAKE_ID, number: 1 }] }, "json"],
  ["cards missing scryfallId 400", "POST", "/api/cardscan/cards", { results: [{ number: 1 }] }, "status"],
  ["cards results not array 400", "POST", "/api/cardscan/cards", { results: "x" }, "status"],
  ["cards over 250 400", "POST", "/api/cardscan/cards",
    { results: Array.from({ length: 251 }, () => ({ scryfallId: FAKE_ID, number: 1 })) }, "status"],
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

// ------------------------------------------------------------- run state

const run = {
  pyDir: "",
  rsDir: "",
  pyScript: "",
  dirs: [],
  children: [],
  buildDirs: [],
  buildChildren: [],
};

function probeState(port) {
  return read(port, "/lab/api/state").then((r) => ({ status: r.status }));
}

// --------------------------------------------------------------- cases

async function runCases() {
  for (const [name, method, urlPath, body, check] of CASES) {
    const init = body === undefined ? { method } : {
      method,
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    };
    const a = await read(settings.pyPort, urlPath, init);
    const b = await read(settings.rsPort, urlPath, init);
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
    reporter.record(ok, name, detail);
  }
}

const HEADER_SET = [
  "content-type",
  "cache-control",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
];

function headerSnapshot(r) {
  const out = {};
  for (const name of HEADER_SET) out[name] = r.headers.get(name) ?? null;
  return out;
}

async function runStaticCases() {
  const appExists = fs.existsSync(path.join(settings.root, "app"));
  for (const urlPath of ["/lab/", "/lab/lab.js", "/lab/index.html"]) {
    const a = await read(settings.pyPort, urlPath);
    const b = await read(settings.rsPort, urlPath);
    const ok = a.status === b.status && a.status === 200
      && JSON.stringify(headerSnapshot(a)) === JSON.stringify(headerSnapshot(b));
    reporter.record(ok, `static ${urlPath}`,
      `py=${a.status} rs=${b.status} pyH=${JSON.stringify(headerSnapshot(a))} rsH=${JSON.stringify(headerSnapshot(b))}`);
  }

  if (appExists) {
    for (const urlPath of ["/", "/scanlab.html"]) {
      const a = await read(settings.pyPort, urlPath);
      const b = await read(settings.rsPort, urlPath);
      reporter.record(a.status === b.status && a.status === 200, `app ${urlPath}`,
        `py=${a.status} rs=${b.status}`);
    }
    // A fingerprinted asset must be immutable; pick one from app/assets.
    const assetsDir = path.join(settings.root, "app", "assets");
    const asset = fs.existsSync(assetsDir)
      ? fs.readdirSync(assetsDir).find((f) => f.endsWith(".js"))
      : undefined;
    if (asset) {
      const urlPath = `/assets/${asset}`;
      const a = await read(settings.pyPort, urlPath);
      const b = await read(settings.rsPort, urlPath);
      reporter.record(a.status === 200 && b.status === 200
        && a.headers.get("cache-control") === "public, max-age=31536000, immutable"
        && b.headers.get("cache-control") === "public, max-age=31536000, immutable",
      `asset immutable ${urlPath}`,
      `pyCC=${a.headers.get("cache-control")} rsCC=${b.headers.get("cache-control")}`);
    }
  }

  for (const urlPath of ["/scan-assets/manifest.json", "/models/cornelius.onnx"]) {
    const a = await read(settings.pyPort, urlPath);
    const b = await read(settings.rsPort, urlPath);
    reporter.record(a.status === b.status && a.status === 200 && a.bytes === b.bytes
      && a.headers.get("content-type") === b.headers.get("content-type"),
    `model ${urlPath}`, `py=${a.status}/${a.bytes}b rs=${b.status}/${b.bytes}b`);
  }

  const a = await read(settings.pyPort, "/lab/does-not-exist.js");
  const b = await read(settings.rsPort, "/lab/does-not-exist.js");
  reporter.record(a.status === b.status && a.status === 404, "static missing 404",
    `py=${a.status} rs=${b.status}`);

  const c = await read(settings.pyPort, "/lab/api/state", { method: "POST" });
  const d = await read(settings.rsPort, "/lab/api/state", { method: "POST" });
  reporter.record(c.status === d.status, "state POST rejected", `py=${c.status} rs=${d.status}`);
}

// --------------------------------------------------------------- lifecycle

async function lifecycle() {
  const collect = async (port) => {
    const out = {};
    const start = await read(port, "/lab/api/run/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "parity run", goal: "verify", expected: "Forest" }),
    });
    out.startStatus = start.status;
    const rid = start.json?.id;
    out.ridShape = typeof rid === "string" && /^\d{8}-\d{6}-parity-run$/.test(rid);
    out.startActive = rid;

    const state = await read(port, "/lab/api/state");
    out.stateActive = state.json?.active;
    out.stateHasRun = Array.isArray(state.json?.runs)
      && state.json.runs.some((r) => r.id === rid);

    const get = await read(port, `/lab/api/run/${rid}`);
    out.getStatus = get.status;
    out.getKeys = get.json ? Object.keys(get.json).sort() : null;
    out.getMetaName = get.json?.meta?.name;
    out.getExpected = get.json?.expected;

    const expected = await read(port, `/lab/api/run/${rid}/expected`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Black Lotus" }),
    });
    out.expStatus = expected.status;
    out.expJson = expected.json;

    const after = await read(port, `/lab/api/run/${rid}`);
    out.expectedAfter = after.json?.expected;

    const ev = await read(port, "/lab/api/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "chat", by: "totoro", text: "hello", label: "greet" }),
    });
    out.evStatus = ev.status;
    out.evKind = ev.json?.kind;
    out.evBy = ev.json?.by;
    out.evText = ev.json?.text;
    out.evLabel = ev.json?.label;
    out.evHasT = typeof ev.json?.t === "string";

    const chat = await read(port, "/lab/api/chat");
    out.chatStatus = chat.status;
    out.chatLen = Array.isArray(chat.json) ? chat.json.length : null;

    const frameBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00]);
    const snap = await read(port, "/lab/api/snapshot?auto=1&w=640&h=480", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: frameBytes,
    });
    out.snapStatus = snap.status;
    out.snapKind = snap.json?.kind;
    out.snapFile = typeof snap.json?.file === "string" && /^snap-\d+\.jpg$/.test(snap.json?.file ?? "");
    out.snapAuto = snap.json?.auto;
    out.snapW = snap.json?.w;
    out.snapH = snap.json?.h;
    if (out.snapFile) {
      const frame = await read(port, `/lab/api/run/${rid}/frames/${snap.json.file}`);
      out.frameStatus = frame.status;
      out.frameBytes = frame.bytes;
    }

    const stop = await read(port, "/lab/api/run/stop", { method: "POST" });
    out.stopStatus = stop.status;
    out.stopActive = stop.json?.stopped;

    const afterStop = await read(port, "/lab/api/state");
    out.stateAfterStop = afterStop.json?.active;

    const restart = await read(port, "/lab/api/run/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "restart" }),
    });
    out.restartStatus = restart.status;
    out.restartRidShape = typeof restart.json?.id === "string"
      && /^\d{8}-\d{6}-restart$/.test(restart.json?.id ?? "");
    const stopRestart = await read(port, "/lab/api/run/stop", { method: "POST" });
    out.restartStop = stopRestart.json?.stopped;
    return out;
  };

  const py = await collect(settings.pyPort);
  const rs = await collect(settings.rsPort);

  const normalise = (view) => {
    const copy = { ...view };
    const rid = copy.startActive;
    for (const key of Object.keys(copy)) {
      if (typeof copy[key] === "string" && rid) copy[key] = copy[key].split(rid).join("<RID>");
    }
    copy.startActive = copy.stopActive = copy.restartStop = copy.stateActive = "<X>";
    if (view.startActive) copy.stateActive = "<RUN>";
    return canon(copy);
  };
  reporter.record(JSON.stringify(normalise(py)) === JSON.stringify(normalise(rs)),
    "run lifecycle parity", `py=${JSON.stringify(py)} rs=${JSON.stringify(rs)}`);
  return { py, rs };
}

// ----------------------------------------------------- persisted run tree

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim())
    .map((line) => JSON.parse(line));
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Drive one run end to end and check what actually reached the disk.
 *
 * The API is a view over `workspace/`; a port that answers correctly but writes
 * a different tree would still pass every request-level comparison, so the run
 * tree itself is part of the contract.
 */
async function persistedRunTree(port, workspaceDir, tag) {
  const frameBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  await read(port, "/lab/api/run/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "persist", goal: "disk", expected: "Forest" }),
  });
  await read(port, "/api/cardscan/telemetry", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      session: "s1",
      platform: "linux",
      device: "cpu",
      records: [
        { t: "2026-12-16T05:00:00.100+00:00", mode: "scan", outcome: "added", waited_ms: 120, answered_by: "server", hits: ["Forest"] },
        { t: "2026-12-16T05:00:01.200+00:00", mode: "scan", outcome: "miss", waited_ms: 900, answered_by: "server", hits: [] },
      ],
    }),
  });
  await read(port, "/lab/api/event", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "note", by: "harness", text: "persisted probe", label: "probe" }),
  });
  const snap = await read(port, "/lab/api/snapshot?auto=1", {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: frameBytes,
  });
  await read(port, "/lab/api/run/stop", { method: "POST" });

  const state = await read(port, "/lab/api/state");
  const listed = (state.json?.runs ?? []).map((r) => r.id);
  // Several runs exist by now (the lifecycle cases each start one); the run this
  // function created is the one stamped `-persist`, newest stamp wins.
  const rid = listed.filter((id) => id.endsWith("-persist")).sort().pop() ?? null;
  const runDir = rid ? path.join(workspaceDir, "workspace", "runs", rid) : "";
  const meta = fs.existsSync(path.join(runDir, "meta.json"))
    ? JSON.parse(fs.readFileSync(path.join(runDir, "meta.json"), "utf8"))
    : null;
  const events = readJsonl(path.join(runDir, "events.jsonl"));
  const telemetry = readJsonl(path.join(runDir, "telemetry.jsonl"));
  const expectedText = fs.existsSync(path.join(runDir, "expected.txt"))
    ? fs.readFileSync(path.join(runDir, "expected.txt"), "utf8")
    : null;
  const frames = fs.existsSync(path.join(runDir, "frames"))
    ? fs.readdirSync(path.join(runDir, "frames"))
    : [];
  const activeFile = path.join(workspaceDir, "workspace", "active");
  const activeText = fs.existsSync(activeFile) ? fs.readFileSync(activeFile, "utf8").trim() : null;

  const view = {
    tag,
    ridShape: typeof rid === "string" && /^\d{8}-\d{6}-persist$/.test(rid),
    listedRuns: listed.length,
    metaName: meta?.name ?? null,
    metaGoal: meta?.goal ?? null,
    metaHasStarted: typeof meta?.started === "string",
    metaEndedStamped: typeof meta?.ended === "string",
    eventKinds: events.map((e) => e.kind),
    eventKindsMatchApi: events.length > 0,
    telemetryRows: telemetry.length,
    telemetryMerged: telemetry.every((row) => row.session === "s1" && row.platform === "linux"
      && row.device === "cpu" && typeof row.rx === "string"),
    telemetryOutcomes: telemetry.map((row) => row.outcome),
    expectedText,
    frameCount: frames.length,
    frameMatchesPosted: frames.length === 1 && snap.json?.file
      ? sha256(fs.readFileSync(path.join(runDir, "frames", snap.json.file))) === sha256(frameBytes)
      : false,
    activeCleared: activeText === "",
  };
  return { view, rid };
}

function comparePersisted(pyView, rsView) {
  const strip = (v) => {
    const copy = { ...v };
    delete copy.tag;
    delete copy.ridShape;
    delete copy.listedRuns;
    return canon(copy);
  };
  reporter.record(pyView.ridShape && rsView.ridShape, "persisted: run id stamped per run",
    `py=${pyView.ridShape} rs=${rsView.ridShape}`);
  reporter.record(JSON.stringify(strip(pyView)) === JSON.stringify(strip(rsView)),
    "persisted: on-disk run tree parity",
    `py=${JSON.stringify(strip(pyView))} rs=${JSON.stringify(strip(rsView))}`);
}

// ------------------------------------------------------------------- SSE

function sseProbe(port, triggerAfterMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const request = http.get(
      { host: settings.host, port, path: "/lab/api/stream", headers: { accept: "text/event-stream" } },
      (res) => {
        res.on("data", (d) => chunks.push(Buffer.from(d)));
        const finish = () => {
          if (settled) return;
          settled = true;
          request.destroy();
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
        };
        if (triggerAfterMs > 0) {
          setTimeout(() => {
            read(port, "/lab/api/run/start", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: "sse" }),
            }).catch(() => {});
          }, triggerAfterMs);
        }
        setTimeout(finish, triggerAfterMs > 0 ? 1800 : 600);
      },
    );
    request.on("error", (err) => {
      if (settled) return;
      settled = true;
      resolve({ error: String(err) });
    });
  });
}

async function runSse() {
  const [a, b] = await Promise.all([sseProbe(settings.pyPort, 0), sseProbe(settings.rsPort, 0)]);
  const headersOk = !a.error && !b.error
    && a.status === 200 && b.status === 200
    && a.headers["content-type"] === "text/event-stream"
    && b.headers["content-type"] === "text/event-stream"
    && a.headers["cache-control"] === "no-cache"
    && b.headers["cache-control"] === "no-cache"
    && a.headers["x-accel-buffering"] === "no"
    && b.headers["x-accel-buffering"] === "no"
    && a.body.startsWith(": hi\n\n") && b.body.startsWith(": hi\n\n");
  reporter.record(headersOk, "sse greeting + headers",
    `py.err=${a.error} rs.err=${b.error} py.body=${JSON.stringify((a.body ?? "").slice(0, 20))}`);

  const [c, d] = await Promise.all([sseProbe(settings.pyPort, 250), sseProbe(settings.rsPort, 250)]);
  reporter.record(!c.error && !d.error && /data: /.test(c.body) && /data: /.test(d.body),
    "sse broadcast after trigger",
    `py.err=${c.error} rs.err=${d.error} py.data=${/data: /.test(c.body)} rs.data=${/data: /.test(d.body)}`);
  await read(settings.pyPort, "/lab/api/run/stop", { method: "POST" });
  await read(settings.rsPort, "/lab/api/run/stop", { method: "POST" });
}

// --------------------------------------------------------------- rebuilds

async function stubRebuild() {
  const a = await read(settings.pyPort, "/lab/api/build", { method: "POST" });
  const b = await read(settings.rsPort, "/lab/api/build", { method: "POST" });
  reporter.record(a.status === b.status && a.status === 200 && a.json?.ok === true
    && b.json?.ok === true && a.json?.log === b.json?.log,
  "controlled rebuild (stub)", `py=${JSON.stringify(a.json)} rs=${JSON.stringify(b.json)}`);
}

/**
 * Strip the parts of a Vite build log that are not part of the contract:
 * terminal colour, this checkout's absolute path and wall-clock durations.
 */
function normaliseBuildLog(text, checkout) {
  return text
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split(checkout).join("<CHECKOUT>")
    .replace(/built in [0-9.]+m?s/g, "built in <T>")
    .replace(/\b\d+m?s\b(?=\s*$)/gm, "<T>")
    .trim();
}

/**
 * Exercise the real controlled rebuild: the checked-in `build.sh` running the
 * real Vite toolchain, in an isolated checkout per control, so neither the
 * source tree nor the other control is touched.
 */
async function realRebuild() {
  if (!realBuildAvailable({ root: settings.root })) {
    reporter.record(false, "real rebuild: Vite toolchain present in the checkout",
      `${settings.root}/frontend/node_modules/vite or shared/languages.json is missing; `
        + "run npm run setup in frontend/ first");
    return;
  }
  const sourceAppBefore = fs.existsSync(path.join(settings.root, "app", "scanlab.html"))
    ? sha256(fs.readFileSync(path.join(settings.root, "app", "scanlab.html")))
    : null;

  // No `app/` in a rebuild checkout: the route under test is what creates it.
  const pyDir = makeIsolatedWorkspace("buildpy", {
    root: settings.root, tmp: tmpBase(), nonce: settings.nonce, inputs: ["static", "snapshot"],
  }).dir;
  const rsDir = makeIsolatedWorkspace("buildrs", {
    root: settings.root, tmp: tmpBase(), nonce: settings.nonce, inputs: ["static", "snapshot"],
  }).dir;
  // Registered before anything can throw: teardown owns whatever got created.
  run.buildDirs.push(pyDir, rsDir);
  placeBuildInputs(pyDir, { root: settings.root });
  placeBuildInputs(rsDir, { root: settings.root });
  const pyScript = placePythonControl(pyDir, { root: settings.root });

  const py = spawnLabProcess({
    cmd: settings.python,
    args: [pyScript],
    cwd: pyDir,
    port: BUILD_PORTS.py,
    env: labEnv({ SCANLAB_HOST: settings.host, SCANLAB_PORT: String(BUILD_PORTS.py) }),
    label: "python(rebuild)",
  });
  const rs = spawnLabProcess({
    cmd: settings.rust,
    args: [],
    cwd: rsDir,
    port: BUILD_PORTS.rs,
    env: labEnv({ SCANLAB_ROOT: rsDir, SCANLAB_HOST: settings.host, SCANLAB_PORT: String(BUILD_PORTS.rs) }),
    label: "rust(rebuild)",
  });
  run.buildChildren.push(py, rs);

  const [pyUp, rsUp] = await Promise.all([
    awaitServer(py, { probe: probeState, timeoutMs: 20000 }),
    awaitServer(rs, { probe: probeState, timeoutMs: 20000 }),
  ]);
  if (!pyUp.ok || !rsUp.ok) {
    reporter.record(false, "real rebuild: controls started",
      `python=${pyUp.detail ?? "ok"} rust=${rsUp.detail ?? "ok"}`);
    return;
  }
  const sentinelPy = installOwnershipSentinel(pyDir, settings.nonce);
  const sentinelRs = installOwnershipSentinel(rsDir, settings.nonce);
  const [ownPy, ownRs] = await Promise.all([
    checkOwnership(read, BUILD_PORTS.py, sentinelPy),
    checkOwnership(read, BUILD_PORTS.rs, sentinelRs),
  ]);
  reporter.record(ownPy.ok && ownRs.ok, "real rebuild: both controls are this run's servers",
    `python=${ownPy.detail} rust=${ownRs.detail}`);

  // A build event is only persisted while a run is active, so open one first.
  for (const port of [BUILD_PORTS.py, BUILD_PORTS.rs]) {
    await read(port, "/lab/api/run/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "rebuild" }),
    });
  }

  const beforePy = await read(BUILD_PORTS.py, "/");
  const beforeRs = await read(BUILD_PORTS.rs, "/");
  reporter.record(beforePy.status === beforeRs.status && beforePy.status === 404,
    "real rebuild: unbuilt checkout serves no app",
    `py=${beforePy.status} rs=${beforeRs.status}`);

  const startedAt = Date.now();
  const a = await read(BUILD_PORTS.py, "/lab/api/build", { method: "POST" });
  const b = await read(BUILD_PORTS.rs, "/lab/api/build", { method: "POST" });
  const buildMs = Date.now() - startedAt;
  reporter.record(a.status === 200 && b.status === 200 && a.json?.ok === true && b.json?.ok === true,
    "real rebuild: both controls report ok",
    `py=${a.status}/${JSON.stringify(a.json?.ok)} rs=${b.status}/${JSON.stringify(b.json?.ok)} ${buildMs}ms`);

  const logPy = normaliseBuildLog(String(a.json?.log ?? ""), pyDir);
  const logRs = normaliseBuildLog(String(b.json?.log ?? ""), rsDir);
  reporter.record(logPy !== "" && logPy === logRs, "real rebuild: identical Vite output",
    `pyTail=${JSON.stringify(logPy.slice(-200))} rsTail=${JSON.stringify(logRs.slice(-200))}`);

  const assetNames = (dir) => {
    const assets = path.join(dir, "app", "assets");
    return fs.existsSync(assets) ? fs.readdirSync(assets).filter((f) => f.endsWith(".js")).sort() : [];
  };
  const assetsPy = assetNames(pyDir);
  const assetsRs = assetNames(rsDir);
  reporter.record(assetsPy.length > 0 && JSON.stringify(assetsPy) === JSON.stringify(assetsRs),
    "real rebuild: identical fingerprinted assets in both checkouts",
    `py=${assetsPy.length} rs=${assetsRs.length}`);

  const asset = assetsPy.find((f) => f.startsWith("scanlab-"));
  if (asset) {
    const servedPy = await read(BUILD_PORTS.py, `/assets/${asset}`);
    const servedRs = await read(BUILD_PORTS.rs, `/assets/${asset}`);
    reporter.record(servedPy.status === 200 && servedRs.status === 200
      && servedPy.headers.get("cache-control") === "public, max-age=31536000, immutable"
      && servedRs.headers.get("cache-control") === "public, max-age=31536000, immutable",
    "real rebuild: the rebuilt asset is served immutably",
    `py=${servedPy.status} rs=${servedRs.status}`);
  }

  const builtEvents = (dir) => {
    const activeRuns = fs.readdirSync(path.join(dir, "workspace", "runs"));
    return activeRuns.flatMap((rid) => readJsonl(path.join(dir, "workspace", "runs", rid, "events.jsonl")))
      .filter((e) => e.kind === "build")
      // The Vite log carries wall-clock durations, which are not the contract.
      .map((e) => ({ ok: e.ok, text: String(e.text).replace(/built in [0-9.]+m?s/, "built in <T>") }));
  };
  reporter.record(JSON.stringify(canon(builtEvents(pyDir))) === JSON.stringify(canon(builtEvents(rsDir))),
    "real rebuild: build event persisted with the same outcome",
    `py=${JSON.stringify(builtEvents(pyDir))} rs=${JSON.stringify(builtEvents(rsDir))}`);

  const sourceAppAfter = fs.existsSync(path.join(settings.root, "app", "scanlab.html"))
    ? sha256(fs.readFileSync(path.join(settings.root, "app", "scanlab.html")))
    : null;
  reporter.record(sourceAppBefore === sourceAppAfter
    && !fs.existsSync(path.join(settings.root, "frontend", "dist-scanlab")),
  "real rebuild: the source checkout was not rebuilt in place",
  `before=${sourceAppBefore} after=${sourceAppAfter}`);

  for (const port of [BUILD_PORTS.py, BUILD_PORTS.rs]) {
    await read(port, "/lab/api/run/stop", { method: "POST" });
  }
}

// --------------------------------------------------------------- lab.py CLI

function runLabPy(cliCopy, port, args) {
  try {
    return execFileSync(settings.python, [cliCopy, ...args], {
      env: { ...process.env, SCANLAB_PORT: String(port), SCANLAB_TLS: "" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    return `ERR:${err.message}`;
  }
}

/**
 * Compare the `lab.py` CLI against both controls.
 *
 * `lab.py` derives its run tree from its own location, so a temporary copy
 * inside each workspace reads that control's runs — the checked-in CLI is never
 * edited and the repository tree is never used as scratch space.
 */
async function runCli(pyRid, rsRid) {
  const pyCopy = placeLabPyCopy(run.pyDir, { root: settings.root });
  const rsCopy = placeLabPyCopy(run.rsDir, { root: settings.root });

  const statusPy = runLabPy(pyCopy, settings.pyPort, ["status"]);
  const statusRs = runLabPy(rsCopy, settings.rsPort, ["status"]);
  reporter.record(statusPy.trim() === statusRs.trim() && statusPy.includes("active: None"),
    "lab.py status parity", `py=${statusPy.trim()} rs=${statusRs.trim()}`);

  const sayPy = runLabPy(pyCopy, settings.pyPort, ["say", "cli", "probe"]);
  const sayRs = runLabPy(rsCopy, settings.rsPort, ["say", "cli", "probe"]);
  const sayOk = (s) => !s.startsWith("ERR:") && s.includes("'kind': 'chat'")
    && s.includes("'by': 'totoro'") && s.includes("'text': 'cli probe'");
  reporter.record(sayOk(sayPy) && sayOk(sayRs), "lab.py say parity",
    `py=${sayPy.slice(0, 140)} rs=${sayRs.slice(0, 140)}`);

  const checkoutPattern = new RegExp(settings.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
  const patterns = [[checkoutPattern, "<CHECKOUT>"]];
  const reportPy = runLabPy(pyCopy, settings.pyPort, ["report", pyRid]);
  const reportRs = runLabPy(rsCopy, settings.rsPort, ["report", rsRid]);
  const normaliseReport = (text, rid, dir) => canon(text.split(rid).join("<RID>").split(dir).join("<BASE>"), { patterns });
  reporter.record(normaliseReport(reportPy, pyRid, run.pyDir) === normaliseReport(reportRs, rsRid, run.rsDir),
    "lab.py report parity",
    `py=${JSON.stringify(normaliseReport(reportPy, pyRid, run.pyDir))} `
    + `rs=${JSON.stringify(normaliseReport(reportRs, rsRid, run.rsDir))}`);
  reporter.record(reportPy.includes("waited p50") && reportPy.includes("frames:"),
    "lab.py report summarises the run", reportPy.slice(0, 200));

  const tailPy = runLabPy(pyCopy, settings.pyPort, ["tail", pyRid, "5"]);
  const tailRs = runLabPy(rsCopy, settings.rsPort, ["tail", rsRid, "5"]);
  // `tail` prints the event's wall clock; only the kind, author and text are contract.
  const eventClock = [/\b\d{2}:\d{2}:\d{2}\.\d{3}\b/g, "<T>"];
  const normaliseTail = (text, rid) => canon(text.split(rid).join("<RID>"), {
    patterns: [...patterns, eventClock],
  });
  reporter.record(normaliseTail(tailPy) === normaliseTail(tailRs) && tailPy.includes("note"),
    "lab.py tail parity", `py=${JSON.stringify(tailPy)} rs=${JSON.stringify(tailRs)}`);

  const chatPy = readJsonl(path.join(run.pyDir, "workspace", "chat.jsonl"));
  const chatRs = readJsonl(path.join(run.rsDir, "workspace", "chat.jsonl"));
  reporter.record(chatPy.length === chatRs.length && chatPy.length > 0
    && chatPy.every((e) => e.kind === "chat") && chatRs.every((e) => e.kind === "chat"),
  "lab.py say persisted to the global chat log",
  `py=${chatPy.length} rs=${chatRs.length}`);
}

// ------------------------------------------------------------------- main

let exitCode = EXIT_OK;

try {
  await assertPortsFree(
    [settings.pyPort, settings.rsPort, BUILD_PORTS.py, BUILD_PORTS.rs],
    settings.host,
  );

  const pyWorkspace = makeIsolatedWorkspace("py", { root: settings.root, tmp: tmpBase(), nonce: settings.nonce });
  const rsWorkspace = makeIsolatedWorkspace("rs", { root: settings.root, tmp: tmpBase(), nonce: settings.nonce });
  run.pyDir = pyWorkspace.dir;
  run.rsDir = rsWorkspace.dir;
  run.pyScript = placePythonControl(run.pyDir, { root: settings.root });
  placeStubBuildScript(run.pyDir);
  placeStubBuildScript(run.rsDir);
  run.dirs = [run.pyDir, run.rsDir];
  reporter.info(`checkout ${settings.root}`);
  reporter.info(`python workspace ${run.pyDir} (copy: ${JSON.stringify(pyWorkspace.mode)})`);
  reporter.info(`rust workspace ${run.rsDir} (copy: ${JSON.stringify(rsWorkspace.mode)})`);
  reporter.info(`rebuild ports ${settings.host}:${BUILD_PORTS.py} (python), ${settings.host}:${BUILD_PORTS.rs} (rust)`);
  reporter.info(`run nonce ${settings.nonce}`);

  const py = spawnLabProcess({
    cmd: settings.python,
    args: [run.pyScript],
    cwd: run.pyDir,
    port: settings.pyPort,
    env: labEnv({ SCANLAB_HOST: settings.host, SCANLAB_PORT: String(settings.pyPort) }),
    label: "python",
  });
  const rs = spawnLabProcess({
    cmd: settings.rust,
    args: [],
    cwd: run.rsDir,
    port: settings.rsPort,
    env: labEnv({ SCANLAB_ROOT: run.rsDir, SCANLAB_HOST: settings.host, SCANLAB_PORT: String(settings.rsPort) }),
    label: "rust",
  });
  run.children.push(py, rs);

  const [pyUp, rsUp] = await Promise.all([
    awaitServer(py, { probe: probeState }),
    awaitServer(rs, { probe: probeState }),
  ]);
  if (!pyUp.ok || !rsUp.ok) {
    console.error(`startup failed: python=${pyUp.detail ?? "ok"} rust=${rsUp.detail ?? "ok"}`);
    console.error("--- python ---\n" + childLogText(py));
    console.error("--- rust ---\n" + childLogText(rs));
    exitCode = EXIT_STARTUP;
  } else {
    const sentinelPy = installOwnershipSentinel(run.pyDir, settings.nonce);
    const sentinelRs = installOwnershipSentinel(run.rsDir, settings.nonce);
    const [ownPy, ownRs] = await Promise.all([
      checkOwnership(read, settings.pyPort, sentinelPy),
      checkOwnership(read, settings.rsPort, sentinelRs),
    ]);
    reporter.record(ownPy.ok, "python control is this run's server", ownPy.detail);
    reporter.record(ownRs.ok, "rust control is this run's server", ownRs.detail);

    reporter.section("catalog + routing");
    await runCases();
    reporter.section("static / app / model serving");
    await runStaticCases();
    reporter.section("run lifecycle");
    await lifecycle();
    reporter.section("persisted run tree");
    const persistedPy = await persistedRunTree(settings.pyPort, run.pyDir, "py");
    const persistedRs = await persistedRunTree(settings.rsPort, run.rsDir, "rs");
    comparePersisted(persistedPy.view, persistedRs.view);
    reporter.section("server-sent events");
    await runSse();
    reporter.section("controlled rebuild");
    await stubRebuild();
    reporter.section("lab.py CLI");
    await runCli(persistedPy.rid, persistedRs.rid);
    reporter.section("real rebuild (Vite, isolated checkout)");
    await realRebuild();
  }
} catch (err) {
  if (err instanceof LabParitySetupError) {
    console.error(`parity setup refused: ${err.message}`);
    exitCode = EXIT_SETUP;
  } else {
    reporter.record(false, "parity harness ran to completion", String(err?.stack ?? err));
    exitCode = EXIT_ASSERTION;
  }
} finally {
  const stoppedMain = await shutdownRun(run.children.splice(0, run.children.length), { host: settings.host });
  const stoppedBuild = await shutdownRun(run.buildChildren.splice(0, run.buildChildren.length), { host: settings.host });
  const leaked = [...new Set([...stoppedMain.leakedPorts, ...stoppedBuild.leakedPorts])];
  const unreaped = [...stoppedMain.unreaped, ...stoppedBuild.unreaped];
  removeWorkspaces([...run.dirs, ...run.buildDirs]);
  reporter.record(leaked.length === 0 && unreaped.length === 0,
    "teardown: every child reaped and every listener released",
    `leaked=${leaked.join(",")} unreaped=${unreaped.join(",")}`);
  console.log(`\n${reporter.summary()}`);
  if (reporter.failures.length) console.log("failing cases: " + reporter.failures.join(", "));
  if (leaked.length) console.log(`LEAKED LISTENERS: ${leaked.join(", ")}`);
  if (leaked.length) exitCode = EXIT_LEAK;
}

process.exit(exitCode === EXIT_OK && reporter.failed === 0 ? EXIT_OK : exitCode);
