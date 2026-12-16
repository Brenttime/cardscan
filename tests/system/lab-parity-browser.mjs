#!/usr/bin/env node
// Lab parity — real-browser scanner load + run lifecycle (plan §5 C4).
//
// Complements `lab-parity-routes.mjs` (HTTP-only differential parity) with a
// genuine headless Chromium driving the Rust service:
//
//   1. the scanner app loads from the Rust endpoint (directly and embedded in
//      the lab page's same-origin iframe),
//   2. the lab page's EventSource connects to the Rust SSE stream,
//   3. a full run lifecycle (start -> active -> stop) runs through the lab UI.
//
// The Rust service runs against an isolated fresh workspace, exactly like the
// routes test, and the same discipline applies: the binary path is resolved
// before anything changes directory, the port is preflighted so a leftover
// server is refused rather than driven, a per-run sentinel proves the process
// answering is the one this run spawned, and teardown always runs. There is no
// Python control here: this verifies the Rust endpoint behaves correctly in a
// real browser, not a byte differential.
//
// Needs Playwright (frontend/node_modules) and a built app/. Run on the build
// host (Brain):
//
//   PARITY_RUST=rust/target-lab/debug/cardscan-lab \
//     node tests/system/lab-parity-browser.mjs
//
// Env overrides: PARITY_ROOT, PARITY_RUST, PARITY_RS_PORT, PARITY_TMP,
// PARITY_HOST. Exit codes: 0 every rule passed, 1 a rule failed, 2 the service
// failed to start, 3 setup refused the run, 4 a listener survived teardown.
import { createRequire } from "node:module";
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
  checkOwnership,
  childLogText,
  createReporter,
  installOwnershipSentinel,
  labEnv,
  resolveSettings,
  shutdownRun,
  spawnLabProcess,
  tmpBase,
} from "./lab-parity-harness.mjs";
import {
  httpRequester,
  makeIsolatedWorkspace,
  removeWorkspaces,
} from "./lab-parity-workspaces.mjs";

const settings = resolveSettings(process.env, { rsPort: 18615 });
const reporter = createReporter();
const read = httpRequester(settings.host);
const require = createRequire(import.meta.url);

const run = { dir: "", dirs: [], children: [] };
let exitCode = EXIT_OK;

function probeState(port) {
  return read(port, "/lab/api/state").then((r) => ({ status: r.status }));
}

const playwrightDir = path.join(settings.root, "frontend", "node_modules", "playwright");

try {
  await assertPortsFree([settings.rsPort], settings.host);

  if (!fs.existsSync(path.join(settings.root, "app", "scanlab.html"))) {
    throw new LabParitySetupError(
      `app/scanlab.html is missing from ${settings.root} — build the frontend first (build.sh)`,
    );
  }
  if (!fs.existsSync(playwrightDir)) {
    throw new LabParitySetupError(
      `Playwright is not installed at ${playwrightDir} — run npm install in frontend/ first`,
    );
  }

  const workspace = makeIsolatedWorkspace("browser", {
    root: settings.root, tmp: tmpBase(), nonce: settings.nonce,
  });
  run.dir = workspace.dir;
  run.dirs = [workspace.dir];
  reporter.info(`checkout ${settings.root}`);
  reporter.info(`rust workspace ${run.dir} (copy: ${JSON.stringify(workspace.mode)})`);
  reporter.info(`run nonce ${settings.nonce}`);

  const server = spawnLabProcess({
    cmd: settings.rust,
    args: [],
    cwd: run.dir,
    port: settings.rsPort,
    env: labEnv({
      SCANLAB_ROOT: run.dir,
      SCANLAB_HOST: settings.host,
      SCANLAB_PORT: String(settings.rsPort),
    }),
    label: "rust(browser)",
  });
  run.children.push(server);

  const up = await awaitServer(server, { probe: probeState, timeoutMs: 20000 });
  if (!up.ok) {
    console.error(`startup failed: ${up.detail}`);
    console.error(childLogText(server));
    exitCode = EXIT_STARTUP;
  } else {
    const sentinel = installOwnershipSentinel(run.dir, settings.nonce);
    const own = await checkOwnership(read, settings.rsPort, sentinel);
    reporter.record(own.ok, "rust control is this run's server", own.detail);

    const { chromium } = require(playwrightDir);
    const browser = await chromium.launch({
      headless: true,
      // Fake camera so the scanner's getUserMedia initialises cleanly in CI.
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
      ],
    });

    // -- 1. scanner app loads directly from the Rust endpoint ----------------
    const direct = await browser.newPage();
    const pageErrors = [];
    direct.on("pageerror", (e) => pageErrors.push(String(e)));
    await direct.goto(`http://${settings.host}:${settings.rsPort}/`, { waitUntil: "domcontentloaded" });
    const directTitle = await direct.title();
    reporter.record(directTitle === "Scrybox Scan Lab — scanner", "scanner app title (direct)", directTitle);
    reporter.record((await direct.$("#root")) !== null, "scanner app #root present");

    // -- 2. lab page: SSE connects, embedded scanner iframe loads ------------
    const lab = await browser.newPage();
    const sseSeen = [];
    lab.on("request", (r) => {
      if (r.url().includes("/lab/api/stream")) sseSeen.push(r.url());
    });
    await lab.goto(`http://${settings.host}:${settings.rsPort}/lab/`, { waitUntil: "domcontentloaded" });
    reporter.record((await lab.title()) === "Scrybox Scan Lab", "lab page title");

    let sseLive = false;
    try {
      await lab.waitForFunction(() => document.getElementById("conn")?.textContent === "live",
        null, { timeout: 8000 });
      sseLive = true;
    } catch {
      /* SSE did not report live */
    }
    reporter.record(sseLive && sseSeen.length > 0, "lab SSE connected to Rust stream",
      `live=${sseLive} requests=${sseSeen.length}`);

    let iframeLoaded = false;
    let iframeTitle = "";
    try {
      await lab.waitForFunction(() => {
        const f = document.getElementById("app");
        return Boolean(f && f.contentDocument && f.contentDocument.title);
      }, null, { timeout: 10000 });
      const frame = lab.frames().find((fr) => fr !== lab.mainFrame()
        && fr.url().startsWith(`http://${settings.host}:${settings.rsPort}/`));
      iframeTitle = frame ? await frame.title() : "";
      iframeLoaded = iframeTitle === "Scrybox Scan Lab — scanner";
    } catch {
      /* iframe never produced a document */
    }
    reporter.record(iframeLoaded, "embedded scanner iframe loaded from Rust endpoint", iframeTitle);

    // -- 3. run lifecycle through the lab UI ---------------------------------
    let started = false;
    let badgeAfterStart = "";
    let activeViaApi = "";
    let badgeAfterStop = "";
    try {
      await lab.fill("#runName", "browser-run");
      await lab.click("#btnStart");
      await lab.waitForFunction(
        () => document.getElementById("runBadge")?.classList.contains("live"),
        null, { timeout: 8000 },
      );
      badgeAfterStart = (await lab.textContent("#runBadge")) ?? "";
      const st = await read(settings.rsPort, "/lab/api/state");
      activeViaApi = String(st.json?.active ?? "");
      await lab.click("#btnStop");
      await lab.waitForFunction(
        () => !document.getElementById("runBadge")?.classList.contains("live"),
        null, { timeout: 8000 },
      );
      badgeAfterStop = (await lab.textContent("#runBadge")) ?? "";
      started = true;
    } catch (err) {
      reporter.info(`lifecycle error: ${err}`);
    }
    reporter.record(started && /^● \S/.test(badgeAfterStart), "run started via lab UI", badgeAfterStart);
    reporter.record(/^\d{8}-\d{6}-browser-run$/.test(activeViaApi), "run active via Rust API", activeViaApi);
    reporter.record(started && badgeAfterStop.trim() === "no run", "run stopped via lab UI", badgeAfterStop);

    if (pageErrors.length > 0) {
      reporter.info(`${pageErrors.length} scanner page error(s), e.g. ${pageErrors[0].slice(0, 120)}`);
    }

    await browser.close().catch(() => {});
  }
} catch (err) {
  if (err instanceof LabParitySetupError) {
    console.error(`parity setup refused: ${err.message}`);
    exitCode = EXIT_SETUP;
  } else {
    console.error("browser harness error:", err);
    reporter.record(false, "browser harness ran to completion", String(err?.stack ?? err));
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
