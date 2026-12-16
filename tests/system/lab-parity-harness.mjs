// Shared harness for the lab-parity system tests (plan §5 C4).
//
// The three `lab-parity*.mjs` tests and the `lab-parity-cleanup.mjs`
// failure-path tests all drive two loopback servers (the Python `server.py`
// control and the Rust `cardscan-lab` service) from one Node process. They used
// to each carry their own copy of the startup, waiting and teardown code, and
// each copy had the same three defects:
//
// 1. `PARITY_RUST` / `PARITY_PY` stayed relative while `spawn()` was given a
//    different `cwd`, so the binary was resolved against the temporary
//    workspace instead of the checkout and the child died with a bare
//    `ENOENT` on an unhandled `error` event.
// 2. Nothing checked the ports first, so a leftover listener from an earlier
//    run answered the readiness probe and the suite reported parity against a
//    server that was not its own, until an unrelated bind failure later.
// 3. The failure path called `process.exit(2)` from inside the `try`, which
//    skips `finally`, orphaning the Python control and leaking its listener.
//
// This module owns the fixes so the behaviour is written and tested once:
// paths are resolved to absolute before any `cwd` change, ports are preflighted
// with a bind probe that never contacts a foreign listener, child `error` and
// early exit are observed, and teardown always runs to completion (children
// reaped, ports proven released) before the process exits.
//
// Exit codes used by every test in this family:
//   0  every assertion passed
//   1  at least one parity assertion failed
//   2  a controlled server failed to start (spawn error, early exit, timeout)
//   3  setup refused the run (missing tool, occupied port, incomplete root)
//   4  a listener this run bound was still bound after teardown
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** Every assertion passed. */
export const EXIT_OK = 0;
/** At least one parity assertion failed. */
export const EXIT_ASSERTION = 1;
/** A controlled server failed to start. */
export const EXIT_STARTUP = 2;
/** Setup refused to start the run. */
export const EXIT_SETUP = 3;
/** A listener this run bound survived teardown. */
export const EXIT_LEAK = 4;

/** The run was refused before any child was spawned. */
export class LabParitySetupError extends Error {}
/** The port is held by a process this harness must not touch. */
export class LabParityPortInUseError extends LabParitySetupError {}
/** The directory the caller started from, captured before any `cwd` change. */
const INVOCATION_CWD = process.cwd();

/** Per-run identity used for the ownership sentinel and temporary workspaces. */
export function runNonce() {
  return `${process.pid.toString(36)}${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

function resolveTool(setting, fallback, cwd) {
  const raw = setting ?? fallback;
  const absolute = path.resolve(cwd, raw);
  if (!fs.existsSync(absolute)) {
    throw new LabParitySetupError(
      `${setting ? raw : "default"} path does not exist: ${absolute}\n`
        + `  ${setting ?? "PARITY_RUST"} must be an absolute or checkout-relative path to the tool;`
        + ` it is resolved against the checkout (${cwd}), never against a spawned server's cwd.`,
    );
  }
  try {
    fs.accessSync(absolute, fs.constants.X_OK);
  } catch {
    throw new LabParitySetupError(`${setting ?? "tool"} is not executable: ${absolute}`);
  }
  return absolute;
}

function portFromEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LabParitySetupError(`${name} must be an integer port, got ${JSON.stringify(raw)}`);
  }
  return port;
}

/**
 * Resolve every path, port and setting a parity test needs, all absolute.
 *
 * `cwd` is captured once, at module load, so a later `spawn({ cwd })` can never
 * change how these paths resolve.
 *
 * @param {NodeJS.ProcessEnv} env environment overrides for this run
 * @param {object} opts defaults: `python`, `rust`, `pyPort`, `rsPort`, `host`
 * @returns {{root: string, python: string, rust: string, pyPort: number,
 *   rsPort: number, host: string, nonce: string}}
 */
export function resolveSettings(env = process.env, opts = {}) {
  const root = path.resolve(env.PARITY_ROOT ?? INVOCATION_CWD);
  for (const required of ["snapshot/catalog.db", "static/index.html", "server.py"]) {
    if (!fs.existsSync(path.join(root, required))) {
      throw new LabParitySetupError(
        `PARITY_ROOT is not a Scan Lab checkout: ${root} has no ${required}`,
      );
    }
  }
  return {
    root,
    python: resolveTool(env.PARITY_PY, ".venv/bin/python", INVOCATION_CWD),
    rust: resolveTool(env.PARITY_RUST, "rust/target-lab/debug/cardscan-lab", INVOCATION_CWD),
    pyPort: portFromEnv(env, "PARITY_PY_PORT", opts.pyPort ?? 18614),
    rsPort: portFromEnv(env, "PARITY_RS_PORT", opts.rsPort ?? 18615),
    host: env.PARITY_HOST ?? "127.0.0.1",
    nonce: runNonce(),
  };
}

/**
 * Where temporary workspaces are created.
 *
 * Hardlink copies need one filesystem, so a runner that wants the fast path sets
 * `PARITY_TMP` to a directory on the same filesystem as the checkout.
 */
export function tmpBase(env = process.env) {
  return env.PARITY_TMP ?? os.tmpdir();
}

// ------------------------------------------------------------------- ports

/**
 * Try to bind `port` and release it again, reporting whether the port is free.
 *
 * The probe only binds; it never connects to, reads from or signals whatever
 * may already hold the port, so a stale listener is left exactly as it was.
 */
export function probePort(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    server.once("error", (err) => {
      server.close(() => done({ free: false, error: err }));
    });
    server.once("listening", () => {
      server.close(() => done({ free: true }));
    });
    server.listen({ host, port, exclusive: true });
  });
}

/**
 * Refuse the run when any port is already bound.
 *
 * @param {number[]} ports ports the run intends to bind
 * @param {string} host loopback address
 * @throws {LabParityPortInUseError} naming the first occupied port
 */
export async function assertPortsFree(ports, host) {
  for (const port of ports) {
    const { free, error } = await probePort(port, host);
    if (!free) {
      throw new LabParityPortInUseError(
        `port ${host}:${port} is already in use by another process `
        + `(${error?.code ?? "unknown"}). Refusing to run: this harness never contacts, `
        + `reuses or kills a foreign listener. Free the port or set PARITY_PY_PORT / `
        + `PARITY_RS_PORT to free ones.`,
      );
    }
  }
}

/** True once nothing can bind `port` any more. */
export async function waitForPortRelease(ports, host, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  const stillBound = [];
  for (const port of ports) {
    let bound = true;
    while (Date.now() < deadline) {
      const { free } = await probePort(port, host);
      if (free) {
        bound = false;
        break;
      }
      await sleep(100);
    }
    if (bound) stillBound.push(port);
  }
  return stillBound;
}

// ------------------------------------------------------------------ sentinel

/**
 * Plant a per-run file inside a workspace's `static/` tree.
 *
 * Both controls serve `static/` verbatim, so fetching the planted file back
 * proves the process that answered is the one this run spawned against *this*
 * workspace. A leftover server from an earlier run serves its own workspace and
 * therefore answers 404 for a nonce this run invented.
 */
export function installOwnershipSentinel(baseDir, nonce) {
  const staticDir = path.join(baseDir, "static");
  fs.mkdirSync(staticDir, { recursive: true });
  const name = `parity-sentinel-${nonce}.txt`;
  const value = `parity-sentinel ${nonce}\n`;
  fs.writeFileSync(path.join(staticDir, name), value);
  return { name, urlPath: `/lab/${name}`, value: value.trimEnd() };
}

/**
 * Check that `fetchFile` reached the server this run started.
 *
 * @param {(port: number, urlPath: string) => Promise<{status: number, text: string}>} fetchFile
 */
export async function checkOwnership(fetchFile, port, sentinel) {
  let response;
  try {
    response = await fetchFile(port, sentinel.urlPath);
  } catch (err) {
    return { ok: false, detail: `sentinel request failed: ${err}` };
  }
  if (response.status !== 200) {
    return { ok: false, detail: `sentinel ${sentinel.urlPath} answered ${response.status}` };
  }
  if (response.text.trimEnd() !== sentinel.value) {
    return { ok: false, detail: `sentinel body was ${JSON.stringify(response.text)}` };
  }
  return { ok: true, detail: `sentinel ${sentinel.name} verified` };
}

// ------------------------------------------------------------------ children

/**
 * Spawn a controlled server, recording spawn errors and exits instead of
 * letting them surface as an unhandled `error` event.
 *
 * @param {object} spec `cmd`, `args`, `cwd`, `env`, `label`
 */
export function spawnLabProcess(spec) {
  const child = spawn(spec.cmd, spec.args ?? [], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = {
    label: spec.label ?? spec.cmd,
    cmd: spec.cmd,
    args: spec.args ?? [],
    cwd: spec.cwd,
    port: spec.port ?? null,
    child,
    stdout: [],
    stderr: [],
    exited: false,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
    startedAt: Date.now(),
  };
  state.finished = new Promise((resolve) => {
    const settle = () => resolve(state);
    child.stdout?.on("data", (d) => state.stdout.push(String(d)));
    child.stderr?.on("data", (d) => state.stderr.push(String(d)));
    child.once("error", (err) => {
      state.spawnError = err;
      state.exited = true;
      settle();
    });
    child.once("exit", (code, signal) => {
      state.exited = true;
      state.exitCode = code;
      state.exitSignal = signal;
      settle();
    });
  });
  return state;
}

/** The captured output of a child, newest `maxChars` characters. */
export function childLogText(state, maxChars = 1200) {
  const text = [...state.stdout, ...state.stderr].join("");
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

/** Why a child is unusable, or `null` while it is still running. */
export function childFailure(state) {
  if (state.spawnError) {
    return { reason: "spawn-error", detail: `${state.spawnError.code ?? state.spawnError.name}: ${state.spawnError.message}` };
  }
  if (state.exited) {
    return {
      reason: "exited-early",
      detail: `exited with code=${state.exitCode} signal=${state.exitSignal} after ${Date.now() - state.startedAt}ms`,
    };
  }
  return null;
}

/**
 * Wait for a server to answer, giving up as soon as its child dies.
 *
 * @param {object} state child state from {@link spawnLabProcess}
 * @param {object} opts `probe(port)`, `timeoutMs`, `pollMs`
 * @returns {Promise<{ok: boolean, reason?: string, detail?: string, status?: number}>}
 */
export async function awaitServer(state, { probe, timeoutMs = 20000, pollMs = 100 }) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    const failure = childFailure(state);
    if (failure) {
      return { ok: false, reason: failure.reason, detail: `${state.label}: ${failure.detail}` };
    }
    try {
      const response = await probe(state.port);
      if (response?.status === 200) {
        return { ok: true, status: 200, detail: `${state.label}: ready in ${Date.now() - state.startedAt}ms` };
      }
      lastStatus = response?.status ?? "no-response";
    } catch {
      lastStatus = "connect-failed";
    }
    await sleep(pollMs);
  }
  return { ok: false, reason: "timeout", detail: `${state.label}: not ready within ${timeoutMs}ms (last status ${lastStatus})` };
}

/**
 * Terminate one child, escalating to SIGKILL and always awaiting its exit.
 *
 * @returns {Promise<{how: string, exited: boolean, code: number|null, signal: string|null}>}
 */
export async function terminateLabProcess(state, { graceMs = 4000 } = {}) {
  if (state.exited || state.spawnError) {
    return {
      how: state.spawnError ? "never-spawned" : "already-exited",
      exited: state.exited,
      code: state.exitCode,
      signal: state.exitSignal,
    };
  }
  state.child.kill("SIGTERM");
  let how = "sigterm";
  let deadline = Date.now() + graceMs;
  while (!state.exited && Date.now() < deadline) await sleep(50);
  if (!state.exited) {
    how = "sigkill";
    state.child.kill("SIGKILL");
    deadline = Date.now() + graceMs;
    while (!state.exited && Date.now() < deadline) await sleep(50);
  }
  return { how, exited: state.exited, code: state.exitCode, signal: state.exitSignal };
}

/**
 * Shut down every child of a run and prove the ports came back.
 *
 * @param {object[]} states children to stop
 * @param {object} opts `host`, `graceMs`
 * @returns {Promise<{terminations: object[], leakedPorts: number[], unreaped: string[]}>}
 */
export async function shutdownRun(states, { host = "127.0.0.1", graceMs = 4000 } = {}) {
  const ports = states.map((s) => s.port).filter((p) => p !== null);
  const terminations = await Promise.all(states.map((s) => terminateLabProcess(s, { graceMs })));
  const leakedPorts = ports.length ? await waitForPortRelease(ports, host) : [];
  const unreaped = states
    .filter((s, i) => !terminations[i].exited && s.spawnError === null)
    .map((s) => s.label);
  return { terminations, leakedPorts, unreaped };
}

// ----------------------------------------------------------------- reporting

/**
 * The pass/fail ledger shared by the parity tests.
 *
 * Every test prints one line per rule so a reviewer can see which promise was
 * checked, and the exit code follows the documented family semantics.
 */
export function createReporter() {
  const state = { passed: 0, failed: 0, skipped: 0, failures: [], skips: [] };
  return {
    section(title) {
      console.log(`== ${title} ==`);
    },
    record(ok, name, detail = "") {
      if (ok) {
        state.passed += 1;
        console.log(`PASS  ${name}`);
      } else {
        state.failed += 1;
        state.failures.push(name);
        console.log(`FAIL  ${name}  ${detail}`);
      }
      return ok;
    },
    /** A rule this host cannot exercise, reported rather than silently passed. */
    skip(name, reason) {
      state.skipped += 1;
      state.skips.push(`${name}: ${reason}`);
      console.log(`SKIP  ${name}  ${reason}`);
    },
    info(message) {
      console.log(`INFO  ${message}`);
    },
    get passed() {
      return state.passed;
    },
    get failed() {
      return state.failed;
    },
    get skipped() {
      return state.skipped;
    },
    get failures() {
      return state.failures;
    },
    summary(extra = {}) {
      const parts = [`${state.passed} passed`, `${state.failed} failed`];
      if (state.skipped) parts.push(`${state.skipped} skipped`);
      for (const [key, value] of Object.entries(extra)) parts.push(`${key}=${value}`);
      return parts.join(", ");
    },
  };
}

// ------------------------------------------------------------- canonicalising

const ISO_TS = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const RUN_STAMP = /\d{8}-\d{6}-/g;

/**
 * Structural comparison input: object keys sorted, per-run ids and clocks
 * erased. `serde_json` sorts keys and `server.py` preserves insertion order, so
 * key order is not part of the contract; run ids and clocks are per-server.
 *
 * @param {unknown} value JSON value
 * @param {object} opts `rid` run id to erase, `patterns` extra replacements
 */
export function canon(value, { rid, patterns = [] } = {}) {
  if (Array.isArray(value)) return value.map((v) => canon(v, { rid, patterns }));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canon(value[key], { rid, patterns });
    return out;
  }
  if (typeof value === "string") {
    let text = value;
    if (rid) text = text.split(rid).join("<RID>");
    for (const [pattern, replacement] of patterns) {
      text = text.replace(pattern, replacement);
    }
    return text.replace(ISO_TS, "<TS>").replace(RUN_STAMP, "<STAMP>-");
  }
  return value;
}

/** Canonical-JSON equality. */
export function jsonEq(a, b, opts) {
  return JSON.stringify(canon(a, opts)) === JSON.stringify(canon(b, opts));
}

/** Environment for a controlled child, with the lab switches made explicit. */
export function labEnv(overrides = {}) {
  return {
    ...process.env,
    // A caller-exported SCANLAB_TLS would otherwise flip the control to HTTPS
    // and the plain-HTTP probe would time out for a server that is actually up.
    SCANLAB_TLS: "",
    ...overrides,
  };
}
