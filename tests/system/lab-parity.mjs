#!/usr/bin/env node
// Lab parity contract test (plan §5 C4): drives the Python `server.py` and the
// Rust `cardscan-lab` service with identical requests and asserts they answer
// identically, so the Rust port can be swapped in without the scanner noticing.
//
// This is a system test: it spawns both servers on loopback, so it needs the
// snapshot catalog, a Python venv with aiohttp and a built Rust binary. Run it
// on the build host (Brain), not on a laptop:
//
//   node tests/system/lab-parity.mjs
//
// Both controls run in their own throwaway workspace, so a run never writes into
// the checkout and a cold start is genuinely cold.
//
// Phases: (1) cold start, (2) restart both controls and re-check, (3) the
// loopback-only default with `SCANLAB_HOST` unset.
//
// Env overrides: PARITY_ROOT, PARITY_PY, PARITY_RUST, PARITY_PY_PORT,
// PARITY_RS_PORT, PARITY_TMP, PARITY_HOST. Exit codes: 0 every rule passed,
// 1 a parity rule failed, 2 a controlled server failed to start, 3 setup
// refused the run, 4 a listener survived teardown (see lab-parity-harness.mjs).
import net from "node:net";
import os from "node:os";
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
  waitForPortRelease,
} from "./lab-parity-harness.mjs";
import {
  httpRequester,
  makeIsolatedWorkspace,
  placePythonControl,
  removeWorkspaces,
  searchEq,
} from "./lab-parity-workspaces.mjs";

// A printing confirmed present in snapshot/catalog.db, and one confirmed absent.
const REAL_ID = "0000419b-0bba-4488-8f7a-6194544ce91e";
const FAKE_ID = "00000000-0000-0000-0000-000000000000";

const settings = resolveSettings(process.env, { pyPort: 5399, rsPort: 5398 });
const read = httpRequester(settings.host);
const reporter = createReporter();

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
  ["cards over 250 400", "POST", "/api/cardscan/cards",
    { results: Array.from({ length: 251 }, () => ({ scryfallId: FAKE_ID, number: 1 })) }, "status"],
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

// ------------------------------------------------------------- run state

/** Workspaces and children this run owns; teardown in `finally` owns them too. */
const run = { pyDir: "", rsDir: "", pyScript: "", dirs: [], children: [] };

function probeState(port) {
  return read(port, "/lab/api/state").then((r) => ({ status: r.status }));
}

/**
 * Start both controls in their isolated workspaces.
 *
 * @param {object} opts `host`: set SCANLAB_HOST explicitly; `defaultHost`: leave it unset
 * @returns {Promise<{ready: boolean, detail?: string}>}
 */
async function startPair({ defaultHost = false } = {}) {
  const pythonEnv = { SCANLAB_PORT: String(settings.pyPort) };
  const rustEnv = { SCANLAB_ROOT: run.rsDir, SCANLAB_PORT: String(settings.rsPort) };
  if (!defaultHost) {
    pythonEnv.SCANLAB_HOST = settings.host;
    rustEnv.SCANLAB_HOST = settings.host;
  }
  const py = spawnLabProcess({
    cmd: settings.python,
    args: [run.pyScript],
    cwd: run.pyDir,
    port: settings.pyPort,
    env: labEnv(pythonEnv),
    label: "python",
  });
  const rs = spawnLabProcess({
    cmd: settings.rust,
    args: [],
    cwd: run.rsDir,
    port: settings.rsPort,
    env: labEnv(rustEnv),
    label: "rust",
  });
  run.children.push(py, rs);
  const [pyUp, rsUp] = await Promise.all([
    awaitServer(py, { probe: probeState }),
    awaitServer(rs, { probe: probeState }),
  ]);
  if (pyUp.ok && rsUp.ok) return { ready: true };
  console.error(`startup failed: python=${pyUp.detail ?? "ok"} rust=${rsUp.detail ?? "ok"}`);
  console.error("--- python ---\n" + childLogText(py));
  console.error("--- rust ---\n" + childLogText(rs));
  return { ready: false };
}

async function stopPair() {
  const stopped = await shutdownRun(run.children.splice(0, run.children.length), { host: settings.host });
  const stillBound = await waitForPortRelease([settings.pyPort, settings.rsPort], settings.host);
  return { stopped, stillBound };
}

async function runCases(phase) {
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
      if (!ok) detail += ` py=${JSON.stringify(a.json).slice(0, 160)} rs=${JSON.stringify(b.json).slice(0, 160)}`;
    } else if (ok && check === "search") {
      ok = searchEq(a.json, b.json);
      if (!ok) detail += ` py.len=${a.json?.length} rs.len=${b.json?.length}`;
    }
    reporter.record(ok, `${phase}: ${name}`, detail);
  }
}

/** The address a non-loopback client would use, or null on a loopback-only host. */
function nonLoopbackAddress() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return null;
}

function connectsTo(address, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** Both controls must stay loopback-only when SCANLAB_HOST is not set. */
async function checkLoopbackDefault() {
  const address = nonLoopbackAddress();
  if (!address) {
    reporter.skip("loopback default binds loopback only", "no non-loopback IPv4 on this host");
    return;
  }
  const [pyLocal, rsLocal] = await Promise.all([
    connectsTo(settings.host, settings.pyPort),
    connectsTo(settings.host, settings.rsPort),
  ]);
  const [pyRemote, rsRemote] = await Promise.all([
    connectsTo(address, settings.pyPort),
    connectsTo(address, settings.rsPort),
  ]);
  reporter.record(pyLocal && rsLocal, "loopback default: both controls answer on 127.0.0.1",
    `python=${pyLocal} rust=${rsLocal}`);
  // A default that drifted to 0.0.0.0 would accept the second pair of connects.
  reporter.record(!pyRemote && !rsRemote, "loopback default: SCANLAB_HOST unset binds loopback only",
    `${address} python=${pyRemote} rust=${rsRemote} (both must be false)`);
  const a = await read(settings.pyPort, "/lab/api/state");
  const b = await read(settings.rsPort, "/lab/api/state");
  reporter.record(jsonEq(a.json, b.json), "loopback default: state parity",
    `py=${JSON.stringify(a.json).slice(0, 120)} rs=${JSON.stringify(b.json).slice(0, 120)}`);
}

// ------------------------------------------------------------------- main

let exitCode = EXIT_OK;

try {
  await assertPortsFree([settings.pyPort, settings.rsPort], settings.host);

  const pyWorkspace = makeIsolatedWorkspace("py", { root: settings.root, tmp: tmpBase(), nonce: settings.nonce });
  const rsWorkspace = makeIsolatedWorkspace("rs", { root: settings.root, tmp: tmpBase(), nonce: settings.nonce });
  run.pyDir = pyWorkspace.dir;
  run.rsDir = rsWorkspace.dir;
  run.pyScript = placePythonControl(run.pyDir, { root: settings.root });
  run.dirs = [run.pyDir, run.rsDir];
  reporter.info(`checkout ${settings.root}`);
  reporter.info(`python workspace ${run.pyDir} (copy: ${JSON.stringify(pyWorkspace.mode)})`);
  reporter.info(`rust workspace ${run.rsDir} (copy: ${JSON.stringify(rsWorkspace.mode)})`);
  reporter.info(`run nonce ${settings.nonce}`);

  reporter.section("phase 1: cold start");
  if ((await startPair()).ready) {
    const sentinelPy = installOwnershipSentinel(run.pyDir, settings.nonce);
    const sentinelRs = installOwnershipSentinel(run.rsDir, settings.nonce);
    const [ownPy, ownRs] = await Promise.all([
      checkOwnership(read, settings.pyPort, sentinelPy),
      checkOwnership(read, settings.rsPort, sentinelRs),
    ]);
    reporter.record(ownPy.ok, "python control is the server this run started", ownPy.detail);
    reporter.record(ownRs.ok, "rust control is the server this run started", ownRs.detail);
    await runCases("cold");

    if (exitCode === EXIT_OK) {
      reporter.section("phase 2: after restart");
      const { stopped, stillBound } = await stopPair();
      reporter.record(stillBound.length === 0 && stopped.unreaped.length === 0,
        "restart: both controls stopped and released their ports",
        `still bound=${stillBound.join(",")} unreaped=${stopped.unreaped.join(",")}`);
      await new Promise((r) => setTimeout(r, 200));
      if ((await startPair()).ready) {
        await runCases("post-restart");

        if (exitCode === EXIT_OK) {
          reporter.section("phase 3: loopback default (SCANLAB_HOST unset)");
          await stopPair();
          await waitForPortRelease([settings.pyPort, settings.rsPort], settings.host);
          if ((await startPair({ defaultHost: true })).ready) {
            await checkLoopbackDefault();
          } else {
            exitCode = EXIT_STARTUP;
          }
        }
      } else {
        exitCode = EXIT_STARTUP;
      }
    }
  } else {
    exitCode = EXIT_STARTUP;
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
  const { leakedPorts, unreaped } = await shutdownRun(run.children.splice(0, run.children.length), {
    host: settings.host,
  });
  removeWorkspaces(run.dirs);
  reporter.record(leakedPorts.length === 0 && unreaped.length === 0,
    "teardown: every child reaped and every listener released",
    `leaked=${leakedPorts.join(",")} unreaped=${unreaped.join(",")}`);
  console.log(`\n${reporter.summary()}`);
  if (reporter.failures.length) console.log("failing cases: " + reporter.failures.join(", "));
  if (leakedPorts.length) console.log(`LEAKED LISTENERS: ${leakedPorts.join(", ")}`);
  if (leakedPorts.length) exitCode = EXIT_LEAK;
}

process.exit(exitCode === EXIT_OK && reporter.failed === 0 ? EXIT_OK : exitCode);
