// Throwaway workspaces and request helpers for the lab-parity system tests.
//
// A parity run must not write into the checkout: starting a run, posting chat
// events and taking snapshots all mutate `workspace/`. Every control therefore
// gets its own `mkdtemp` base holding the read-only inputs it serves
// (`static/`, `snapshot/`, `app/`), which is also what makes the per-run
// ownership sentinel possible — a leftover server answers 404 for a nonce this
// run invented, because it serves a different directory.
//
// Copies prefer hardlinks (`cp -al`), which is instant and behaviourally
// identical for read-only inputs, and fall back to a real copy when the
// temporary base is on another filesystem. Set PARITY_TMP to a directory on the
// checkout's filesystem to get the fast path.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import { LabParitySetupError } from "./lab-parity-harness.mjs";

/** Inputs a control serves; everything else in the checkout is irrelevant. */
const SERVED_INPUTS = ["static", "snapshot", "app"];

/**
 * Copy `src` into `dst`, hardlinking when one filesystem allows it.
 *
 * Plain files are copied with `copyFileSync` (there is nothing to link
 * recursively), so the helper works for both tree and file inputs.
 */
export function copyTree(src, dst) {
  if (fs.statSync(src).isFile()) {
    fs.copyFileSync(src, dst);
    return "copy";
  }
  let mode;
  try {
    execFileSync("cp", ["-al", src, dst], { stdio: "ignore" });
    mode = "hardlink";
  } catch {
    // A failing `cp -al` can still have created the destination directory, and
    // `cp -a src dst` then nests `src` *inside* it instead of copying it.
    fs.rmSync(dst, { recursive: true, force: true });
    try {
      execFileSync("cp", ["-a", src, dst], { stdio: "ignore" });
    } catch (err) {
      throw new LabParitySetupError(`could not copy ${src} into ${dst}: ${err.message}`);
    }
    mode = "copy";
  }
  const expected = fs.readdirSync(src).sort();
  const actual = fs.readdirSync(dst).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new LabParitySetupError(
      `workspace copy of ${src} into ${dst} is wrong: expected [${expected}] got [${actual}]`,
    );
  }
  return mode;
}

/**
 * Create one isolated workspace for a control.
 *
 * @param {string} name label used in the temporary directory name
 * @param {object} opts `root` checkout, `tmp` temporary base, `nonce` run id,
 *   `inputs` subset of the served inputs to copy (default: all of them)
 * @returns {{dir: string, mode: string}} workspace directory and copy mode
 */
export function makeIsolatedWorkspace(name, { root, tmp, nonce, inputs = SERVED_INPUTS }) {
  const dir = fs.mkdtempSync(path.join(tmp, `parity-${name}-${nonce}-`));
  fs.mkdirSync(path.join(dir, "workspace", "runs"), { recursive: true });
  const modes = {};
  for (const input of inputs) {
    const src = path.join(root, input);
    if (fs.existsSync(src)) modes[input] = copyTree(src, path.join(dir, input));
  }
  return { dir, mode: modes };
}

/** Put the Python control's own script into its workspace (it derives ROOT from `__file__`). */
export function placePythonControl(workspaceDir, { root }) {
  fs.copyFileSync(path.join(root, "server.py"), path.join(workspaceDir, "server.py"));
  return path.join(workspaceDir, "server.py");
}

/**
 * Put a temporary copy of `lab.py` into a workspace.
 *
 * `lab.py` resolves its run tree from its own location, so a copy inside the
 * workspace reads that control's runs: that is how `report` and `tail` are
 * compared without editing the checked-in CLI.
 */
export function placeLabPyCopy(workspaceDir, { root }) {
  fs.copyFileSync(path.join(root, "lab.py"), path.join(workspaceDir, "lab.py"));
  return path.join(workspaceDir, "lab.py");
}

/** Remove the workspaces a run created; best effort, never throws. */
export function removeWorkspaces(dirs) {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      console.error(`could not remove workspace ${dir}: ${err?.message ?? err}`);
    }
  }
}

/**
 * A `fetch`-like reader over plain HTTP.
 *
 * @param {string} host loopback address
 * @returns {(port: number, urlPath: string, init?: object) => Promise<{status: number, text: string, headers: object, bytes: number, json: unknown|null}>}
 */
export function httpRequester(host) {
  return async (port, urlPath, init = {}) => {
    const res = await fetch(`http://${host}:${port}${urlPath}`, { redirect: "manual", ...init });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString("utf8");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json, bytes: buf.length };
  };
}

/**
 * A reader that accepts the lab's self-signed certificate, mirroring `lab.py`'s
 * unverified TLS context.
 */
export function httpsRequester(host) {
  return (port, urlPath, init = {}) =>
    new Promise((resolve, reject) => {
      const headers = { ...(init.headers ?? {}) };
      let payload;
      if (init.body !== undefined) {
        payload = Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body));
        headers["content-type"] ??= "application/json";
        headers["content-length"] = String(payload.length);
      }
      const request = https.request(
        {
          host,
          port,
          method: init.method ?? "GET",
          path: urlPath,
          headers,
          rejectUnauthorized: false,
        },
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
      request.on("error", reject);
      if (payload) request.write(payload);
      request.end();
    });
}

/**
 * Search results carry no ORDER BY, so row order is not part of the contract:
 * compare the multiset of printing ids instead of the array itself.
 */
export function searchEq(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const ids = (xs) => xs.map((c) => c?.scryfall_id ?? c?.id ?? "").sort();
  return JSON.stringify(ids(a)) === JSON.stringify(ids(b));
}

/**
 * Plant the deterministic stub `build.sh` used by the fast parity workspaces.
 *
 * The controlled-rebuild route is otherwise exercised against the real
 * frontend toolchain, which is slow and mutates the tree; the stub keeps the
 * per-request log comparison exact and fast.
 */
export function placeStubBuildScript(dir) {
  const script = path.join(dir, "build.sh");
  fs.writeFileSync(script, '#!/usr/bin/env bash\necho "stub build ok"\nexit 0\n');
  fs.chmodSync(script, 0o755);
  return script;
}

/** Root entries an isolated checkout needs in order to run the real rebuild. */
const CHECKOUT_BUILD_INPUTS = ["build.sh", "package.json", "frontend", "shared"];

/**
 * Copy the real rebuild inputs into an isolated checkout.
 *
 * `frontend/src` imports `../../../shared/...`, so a checkout without `shared/`
 * fails the Vite build with an unresolved import; the checked-in `build.sh` is
 * copied verbatim so the route runs the production script, not a stand-in.
 */
export function placeBuildInputs(dir, { root }) {
  for (const entry of CHECKOUT_BUILD_INPUTS) {
    const src = path.join(root, entry);
    if (!fs.existsSync(src)) {
      throw new Error(`checkout input missing: ${src}`);
    }
    copyTree(src, path.join(dir, entry));
  }
}

/** True when this checkout can run the real Vite build. */
export function realBuildAvailable({ root }) {
  return fs.existsSync(path.join(root, "frontend", "node_modules", "vite"))
    && fs.existsSync(path.join(root, "frontend", "package.json"))
    && fs.existsSync(path.join(root, "shared", "languages.json"));
}
