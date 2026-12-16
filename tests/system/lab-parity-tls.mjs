#!/usr/bin/env node
// Lab parity — optional TLS transport (plan §5 C4).
//
// Differential parity for the `SCANLAB_TLS=1` path: `server.py` and the Rust
// `cardscan-lab` service both serve the lab API over HTTPS with a throwaway
// self-signed certificate, and must answer identically. This closes the TLS gap
// left by `lab-parity-routes.mjs` (which runs over plain HTTP) — the rustls
// (ring) listener in `rust/lab/src/tls.rs` is exercised here at runtime against
// the Python control on the same machine.
//
// `lab.py` is also driven over TLS: it selects `https` and an unverified SSL
// context when `SCANLAB_TLS=1`, exactly as the lab harness would.
//
// System test: needs the snapshot catalog, a Python venv with aiohttp, a built
// Rust binary and `openssl` on PATH (to mint the lab certificate). Run it on the
// build host (Brain):
//
//   PARITY_RUST=rust/target-lab/debug/cardscan-lab \
//     node tests/system/lab-parity-tls.mjs
//
// Env overrides: PARITY_ROOT, PARITY_PY, PARITY_RUST, PARITY_PY_PORT,
// PARITY_RS_PORT, PARITY_TMP, PARITY_HOST. Exit codes: 0 every rule passed,
// 1 a parity rule failed, 2 a controlled server failed to start, 3 setup
// refused the run, 4 a listener survived teardown (see lab-parity-harness.mjs).
import { execFileSync } from "node:child_process";
import https from "node:https";
import fs from "node:fs";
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
  httpsRequester,
  makeIsolatedWorkspace,
  placeLabPyCopy,
  placePythonControl,
  removeWorkspaces,
} from "./lab-parity-workspaces.mjs";

const settings = resolveSettings(process.env, { pyPort: 18614, rsPort: 18615 });
const read = httpsRequester(settings.host);
const reporter = createReporter();

const run = { pyDir: "", rsDir: "", pyScript: "", dirs: [], children: [] };

/** Mint a throwaway self-signed certificate both controls will load. */
function mintCertificate(certsDir) {
  fs.mkdirSync(certsDir, { recursive: true });
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048",
    "-keyout", path.join(certsDir, "key.pem"),
    "-out", path.join(certsDir, "cert.pem"),
    "-nodes", "-days", "1", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
}

function probeState(port) {
  return read(port, "/lab/api/state").then((r) => ({ status: r.status }));
}

/** The certificate the server presented, or null when the handshake failed. */
function peerCertificate(port) {
  return new Promise((resolve) => {
    const request = https.request(
      { host: settings.host, port, method: "GET", path: "/lab/api/state", rejectUnauthorized: false },
      (res) => {
        const cert = res.socket?.getPeerCertificate?.() ?? null;
        res.resume();
        res.on("end", () => resolve(cert));
      },
    );
    request.on("error", () => resolve(null));
    request.setTimeout(3000, () => {
      request.destroy();
      resolve(null);
    });
    request.end();
  });
}

/** A trimmed run lifecycle over TLS: start -> get -> expected -> stop -> restart. */
async function tlsLifecycle(port) {
  const out = {};
  const start = await read(port, "/lab/api/run/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "tls-run" }),
  });
  out.startStatus = start.status;
  const rid = start.json?.id;
  out.ridShape = typeof rid === "string" && /^\d{8}-\d{6}-tls-run$/.test(rid);
  out.startActive = rid;

  const get = await read(port, `/lab/api/run/${rid}`);
  out.getStatus = get.status;
  out.getKeys = get.json ? Object.keys(get.json).sort() : null;
  out.getMetaName = get.json?.meta?.name;

  const expected = await read(port, `/lab/api/run/${rid}/expected`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Black Lotus" }),
  });
  out.expStatus = expected.status;

  const after = await read(port, `/lab/api/run/${rid}`);
  out.expectedAfter = after.json?.expected;

  const stop = await read(port, "/lab/api/run/stop", { method: "POST" });
  out.stopStatus = stop.status;
  out.stopActive = stop.json?.stopped;

  const restart = await read(port, "/lab/api/run/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "tls-restart" }),
  });
  out.restartRidShape = typeof restart.json?.id === "string"
    && /^\d{8}-\d{6}-tls-restart$/.test(restart.json?.id ?? "");
  await read(port, "/lab/api/run/stop", { method: "POST" });
  return out;
}

function lifecycleEq(a, b) {
  const copy = (view) => {
    const out = { ...view };
    const rid = view.startActive;
    for (const key of Object.keys(out)) {
      if (typeof out[key] === "string" && rid) out[key] = out[key].split(rid).join("<RID>");
    }
    out.startActive = out.stopActive = "<X>";
    return canon(out);
  };
  return JSON.stringify(copy(a)) === JSON.stringify(copy(b));
}

function runLabPy(cliCopy, port, args) {
  try {
    return execFileSync(settings.python, [cliCopy, ...args], {
      env: { ...process.env, SCANLAB_PORT: String(port), SCANLAB_TLS: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    return `ERR:${err.message}`;
  }
}

let exitCode = EXIT_OK;

try {
  await assertPortsFree([settings.pyPort, settings.rsPort], settings.host);

  const pyWorkspace = makeIsolatedWorkspace("tls-py", { root: settings.root, tmp: tmpBase(), nonce: settings.nonce });
  const rsWorkspace = makeIsolatedWorkspace("tls-rs", { root: settings.root, tmp: tmpBase(), nonce: settings.nonce });
  run.pyDir = pyWorkspace.dir;
  run.rsDir = rsWorkspace.dir;
  run.pyScript = placePythonControl(run.pyDir, { root: settings.root });
  run.dirs = [run.pyDir, run.rsDir];
  mintCertificate(path.join(run.pyDir, "certs"));
  mintCertificate(path.join(run.rsDir, "certs"));
  reporter.info(`python workspace ${run.pyDir}`);
  reporter.info(`rust workspace ${run.rsDir}`);
  reporter.info(`run nonce ${settings.nonce}`);

  const py = spawnLabProcess({
    cmd: settings.python,
    args: [run.pyScript],
    cwd: run.pyDir,
    port: settings.pyPort,
    env: labEnv({ SCANLAB_HOST: settings.host, SCANLAB_PORT: String(settings.pyPort), SCANLAB_TLS: "1" }),
    label: "python",
  });
  const rs = spawnLabProcess({
    cmd: settings.rust,
    args: [],
    cwd: run.rsDir,
    port: settings.rsPort,
    env: labEnv({
      SCANLAB_ROOT: run.rsDir,
      SCANLAB_HOST: settings.host,
      SCANLAB_PORT: String(settings.rsPort),
      SCANLAB_TLS: "1",
    }),
    label: "rust",
  });
  run.children.push(py, rs);

  const [pyUp, rsUp] = await Promise.all([
    awaitServer(py, { probe: probeState }),
    awaitServer(rs, { probe: probeState }),
  ]);
  if (!pyUp.ok || !rsUp.ok) {
    console.error(`TLS startup failed: python=${pyUp.detail ?? "ok"} rust=${rsUp.detail ?? "ok"}`);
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

    reporter.section("state + redirect over TLS");
    const [statePy, stateRs] = await Promise.all([
      read(settings.pyPort, "/lab/api/state"),
      read(settings.rsPort, "/lab/api/state"),
    ]);
    reporter.record(statePy.status === 200 && stateRs.status === 200 && jsonEq(statePy.json, stateRs.json),
      "state parity over TLS",
      `py=${statePy.status} rs=${stateRs.status} py=${statePy.text.slice(0, 80)} rs=${stateRs.text.slice(0, 80)}`);

    const [redirectPy, redirectRs] = await Promise.all([
      read(settings.pyPort, "/lab"),
      read(settings.rsPort, "/lab"),
    ]);
    reporter.record(redirectPy.status === 302 && redirectRs.status === 302
      && redirectPy.headers.location === redirectRs.headers.location,
    "lab redirect 302 over TLS",
    `py=${redirectPy.status}/${redirectPy.headers.location} rs=${redirectRs.status}/${redirectRs.headers.location}`);

    const [certPy, certRs] = await Promise.all([
      peerCertificate(settings.pyPort),
      peerCertificate(settings.rsPort),
    ]);
    reporter.record(certPy?.subject?.CN === "localhost" && certRs?.subject?.CN === "localhost",
      "both controls present the minted lab certificate",
      `py=${certPy?.subject?.CN} rs=${certRs?.subject?.CN}`);

    reporter.section("run lifecycle over TLS");
    const [lifecyclePy, lifecycleRs] = await Promise.all([
      tlsLifecycle(settings.pyPort),
      tlsLifecycle(settings.rsPort),
    ]);
    reporter.record(lifecyclePy.ridShape && lifecycleRs.ridShape && lifecycleEq(lifecyclePy, lifecycleRs),
      "run lifecycle parity over TLS",
      `py=${JSON.stringify(lifecyclePy)} rs=${JSON.stringify(lifecycleRs)}`);

    reporter.section("lab.py over TLS");
    const pyCopy = placeLabPyCopy(run.pyDir, { root: settings.root });
    const rsCopy = placeLabPyCopy(run.rsDir, { root: settings.root });
    const statusPy = runLabPy(pyCopy, settings.pyPort, ["status"]);
    const statusRs = runLabPy(rsCopy, settings.rsPort, ["status"]);
    reporter.record(statusPy.trim() === statusRs.trim() && statusPy.includes("active: None"),
      "lab.py status parity over TLS", `py=${statusPy.trim()} rs=${statusRs.trim()}`);

    const sayPy = runLabPy(pyCopy, settings.pyPort, ["say", "tls", "probe"]);
    const sayRs = runLabPy(rsCopy, settings.rsPort, ["say", "tls", "probe"]);
    const sayOk = (text) => !text.startsWith("ERR:") && text.includes("'kind': 'chat'")
      && text.includes("'by': 'totoro'") && text.includes("'text': 'tls probe'");
    reporter.record(sayOk(sayPy) && sayOk(sayRs), "lab.py say parity over TLS",
      `py=${sayPy.slice(0, 140)} rs=${sayRs.slice(0, 140)}`);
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
