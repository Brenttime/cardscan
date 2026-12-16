#!/usr/bin/env node
// Failure-path tests for the lab-parity harnesses (plan §5 C4).
//
// The three parity tests are only trustworthy if a failed run leaves the build
// host exactly as it found it. These cases drive the real test scripts as
// subprocesses through the failure modes that were observed in practice and
// assert the harness fails safely:
//
//  - an occupied port is refused *before* anything is spawned, without ever
//    contacting the process that holds it (the old harness bound nothing, so a
//    leftover server answered the readiness probe and 40+ assertions were
//    recorded against a process this run did not start);
//  - a control that cannot be spawned is reported instead of raising an
//    unhandled `error` event that skipped teardown and orphaned the other
//    control;
//  - a control that exits immediately is noticed instead of being waited for
//    until the readiness timeout;
//  - a completed or aborted run releases every listener and removes every
//    temporary workspace.
//
// Run on the build host:  node tests/system/lab-parity-cleanup.mjs
// Exit codes: 0 every rule passed, 1 a rule failed (see lab-parity-harness.mjs).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EXIT_OK,
  EXIT_SETUP,
  EXIT_STARTUP,
  createReporter,
  probePort,
  resolveSettings,
  tmpBase,
} from "./lab-parity-harness.mjs";

const settings = resolveSettings(process.env);
const reporter = createReporter();
const here = path.dirname(fileURLToPath(import.meta.url));
const PARITY_TEST = path.join(here, "lab-parity.mjs");
const scratch = fs.mkdtempSync(path.join(tmpBase(), "parity-cleanup-"));
const started = [];

/** A TCP port the kernel assigned and nothing is listening on any more. */
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Hold a port for the rest of the run, counting what reaches it.
 *
 * `respond` makes it look like a stale lab server; a bare listener is enough to
 * prove the harness neither reuses nor signals it.
 */
function holdPort({ respond = false } = {}) {
  const sockets = new Set();
  const held = { port: 0, connections: 0, requests: 0 };
  const server = respond
    ? http.createServer((req, res) => {
      held.requests += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ active: null, runs: [] }));
    })
    : net.createServer();
  server.on("connection", (socket) => {
    held.connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (!respond) socket.destroy();
  });
  held.listen = () =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        held.port = server.address().port;
        resolve(held.port);
      });
    });
  held.release = () =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  started.push(held);
  return held;
}

/** Ports of `ports` that are still bound. */
async function boundPorts(ports) {
  const bound = [];
  for (const port of ports) {
    const { free } = await probePort(port, "127.0.0.1");
    if (!free) bound.push(port);
  }
  return bound;
}

function scratchEntries() {
  return fs.existsSync(scratch) ? fs.readdirSync(scratch).filter((f) => f.startsWith("parity-")) : [];
}

/**
 * Live processes whose command line matches `pattern`, read from /proc.
 *
 * `pgrep -f` matches this very harness's own command line when the pattern
 * appears in it, so /proc is read directly and the pattern is specific enough
 * to only ever match a lab control (a workspace `server.py`, the lab binary).
 */
function processesMatching(pattern) {
  const found = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let cmdline = "";
    try {
      cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\u0000").join(" ");
    } catch {
      continue; // process went away
    }
    if (pattern.test(cmdline)) found.push(`${entry}: ${cmdline}`);
  }
  return found;
}

/** A controlled lab server started from a parity workspace. */
const CONTROL_PATTERN = /parity-[a-z]+-[^/\s]+\/server\.py|parity-[a-z]+-[^/\s]+\/.*cardscan-lab/;

/** Run one parity test as a subprocess and capture how it ended. */
function runParityTest({ env = {}, timeoutMs = 300000 }) {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [PARITY_TEST], {
    encoding: "utf8",
    env: {
      ...process.env,
      PARITY_ROOT: settings.root,
      PARITY_PY: settings.python,
      PARITY_RUST: settings.rust,
      PARITY_TMP: scratch,
      ...env,
    },
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    signal: result.signal,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    elapsedMs: Date.now() - startedAt,
    error: result.error?.code ?? null,
  };
}

/** A file that exists and is executable but cannot be exec'd: bad interpreter. */
function writeUnspawnableScript(dir) {
  const script = path.join(dir, "unspawnable-control");
  fs.writeFileSync(script, "#!/nonexistent-parity-probe/interpreter\nexit 1\n");
  fs.chmodSync(script, 0o755);
  return script;
}

/** A control that exits as soon as it starts. */
function writeImmediatelyExitingControl(dir) {
  const script = path.join(dir, "exits-at-once");
  fs.writeFileSync(script, "#!/bin/sh\nexit 3\n");
  fs.chmodSync(script, 0o755);
  return script;
}

try {
  // --- A: an occupied port is refused before anything is spawned -------------
  const heldForeign = holdPort();
  const occupied = await heldForeign.listen();
  const spareForA = await freePort();
  const refusal = runParityTest({ env: { PARITY_PY_PORT: String(occupied), PARITY_RS_PORT: String(spareForA) } });
  reporter.record(refusal.status === EXIT_SETUP,
    "occupied port: the run is refused with the documented setup exit code",
    `status=${refusal.status} signal=${refusal.signal} err=${refusal.error}`);
  reporter.record(/already in use/.test(refusal.output),
    "occupied port: the refusal names the held port",
    refusal.output.slice(-400));
  const occupiedStillBound = !(await probePort(occupied, "127.0.0.1")).free;
  reporter.record(occupiedStillBound && heldForeign.connections === 0,
    "occupied port: the foreign listener was left untouched",
    `stillBound=${occupiedStillBound} connections=${heldForeign.connections}`);
  reporter.record((await boundPorts([spareForA])).length === 0,
    "occupied port: nothing was bound on the spare port",
    `bound=${(await boundPorts([spareForA])).join(",")}`);
  reporter.record(scratchEntries().length === 0,
    "occupied port: no temporary workspace was created",
    scratchEntries().join(","));

  // --- B: a stale server that answers is still refused ----------------------
  const stale = holdPort({ respond: true });
  const stalePort2 = await stale.listen();
  const spareForB = await freePort();
  const staleRun = runParityTest({ env: { PARITY_PY_PORT: String(stalePort2), PARITY_RS_PORT: String(spareForB) } });
  reporter.record(staleRun.status === EXIT_SETUP,
    "stale server: a live foreign responder is refused, not adopted",
    `status=${staleRun.status} output=${staleRun.output.slice(-300)}`);
  reporter.record(stale.requests === 0,
    "stale server: the foreign responder received no request",
    `requests=${stale.requests}`);
  reporter.record((await boundPorts([stalePort2])).length === 1,
    "stale server: the foreign responder is still listening",
    `bound=${(await boundPorts([stalePort2])).join(",")}`);
  await stale.release();

  // --- C: a control that cannot be spawned does not orphan the other --------
  const unspawnable = writeUnspawnableScript(scratch);
  const spawnPortPy = await freePort();
  const spawnPortRs = await freePort();
  const spawnRun = runParityTest({
    env: {
      PARITY_PY_PORT: String(spawnPortPy),
      PARITY_RS_PORT: String(spawnPortRs),
      PARITY_RUST: unspawnable,
    },
  });
  reporter.record(spawnRun.status === EXIT_STARTUP,
    "spawn failure: reported as a startup failure, not an unhandled error",
    `status=${spawnRun.status} output=${spawnRun.output.slice(-400)}`);
  reporter.record(!/Unhandled 'error' event/.test(spawnRun.output),
    "spawn failure: no unhandled error event escaped the harness",
    spawnRun.output.slice(-200));
  const spawnBound = await boundPorts([spawnPortPy, spawnPortRs]);
  reporter.record(spawnBound.length === 0,
    "spawn failure: no listener left behind", `bound=${spawnBound.join(",")}`);
  const orphaned = processesMatching(CONTROL_PATTERN);
  reporter.record(orphaned.length === 0,
    "spawn failure: no orphaned control process", orphaned.join(" | "));

  // --- D: an early child exit is noticed instead of timing out --------------
  const exiting = writeImmediatelyExitingControl(scratch);
  const earlyPortPy = await freePort();
  const earlyPortRs = await freePort();
  const earlyRun = runParityTest({
    env: {
      PARITY_PY_PORT: String(earlyPortPy),
      PARITY_RS_PORT: String(earlyPortRs),
      PARITY_PY: exiting,
    },
  });
  reporter.record(earlyRun.status === EXIT_STARTUP,
    "early exit: reported as a startup failure",
    `status=${earlyRun.status} output=${earlyRun.output.slice(-400)}`);
  reporter.record(earlyRun.elapsedMs < 60000,
    "early exit: noticed without waiting out the readiness timeout",
    `elapsed=${earlyRun.elapsedMs}ms`);
  const earlyBound = await boundPorts([earlyPortPy, earlyPortRs]);
  reporter.record(earlyBound.length === 0,
    "early exit: no listener left behind", `bound=${earlyBound.join(",")}`);

  // --- E: the success path also leaves nothing behind -----------------------
  const successPortPy = await freePort();
  const successPortRs = await freePort();
  const successRun = runParityTest({
    env: { PARITY_PY_PORT: String(successPortPy), PARITY_RS_PORT: String(successPortRs) },
    timeoutMs: 600000,
  });
  reporter.record(successRun.status === EXIT_OK,
    "success path: the parity test itself passes",
    `status=${successRun.status} output=${successRun.output.slice(-600)}`);
  const successBound = await boundPorts([successPortPy, successPortRs]);
  reporter.record(successBound.length === 0,
    "success path: both listeners released", `bound=${successBound.join(",")}`);
  reporter.record(scratchEntries().length === 0,
    "success path: temporary workspaces removed", scratchEntries().join(","));
} catch (err) {
  reporter.record(false, "cleanup harness ran to completion", String(err?.stack ?? err));
} finally {
  for (const held of started) {
    await held.release?.();
  }
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  console.log(`\n${reporter.summary()}`);
  if (reporter.failures.length) console.log("failing cases: " + reporter.failures.join(", "));
}

process.exit(reporter.failed === 0 ? EXIT_OK : 1);
