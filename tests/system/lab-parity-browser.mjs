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
// It runs the Rust service against an isolated fresh temp workspace, exactly
// like the routes test. There is no Python control here: this verifies the Rust
// endpoint behaves correctly in a real browser, not a byte differential.
//
// Needs Playwright (frontend/node_modules) and a built app/. Run on Brain:
//
//   PARITY_RUST=rust/target-lab/debug/cardscan-lab \
//     node tests/system/lab-parity-browser.mjs
//
// Env overrides: PARITY_ROOT, PARITY_RUST, PARITY_RS_PORT, PARITY_TMP.
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("../../frontend/node_modules/playwright");

const ROOT = path.resolve(process.env.PARITY_ROOT ?? ".");
const RS = process.env.PARITY_RUST ?? "rust/target-lab/debug/cardscan-lab";
const PORT = Number(process.env.PARITY_RS_PORT ?? 18615);
const TMP_BASE = process.env.PARITY_TMP ?? os.tmpdir();
const BASE = `http://127.0.0.1:${PORT}`;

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

// ---------------------------------------------------------------- workspace

function makeWorkspace() {
  const base = fs.mkdtempSync(path.join(TMP_BASE, "parity-browser-"));
  fs.mkdirSync(path.join(base, "workspace"), { recursive: true });
  for (const d of ["static", "snapshot", "app"]) {
    const src = path.join(ROOT, d);
    if (fs.existsSync(src)) {
      try {
        execFileSync("cp", ["-al", src, path.join(base, d)], { stdio: "ignore" });
      } catch {
        execFileSync("cp", ["-r", src, path.join(base, d)], { stdio: "ignore" });
      }
    }
  }
  return base;
}

async function waitReady() {
  for (let i = 0; i < 160; i += 1) {
    try {
      const r = await fetch(`${BASE}/lab/api/state`);
      if (r.status === 200) return true;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  return false;
}

// ---------------------------------------------------------------- main

let base;
let server;
let browser;

try {
  if (!fs.existsSync(path.join(ROOT, "app", "scanlab.html"))) {
    console.error("app/scanlab.html missing — build the frontend first (build.sh)");
    process.exit(2);
  }
  base = makeWorkspace();
  server = spawn(RS, [], {
    cwd: ROOT,
    env: { ...process.env, SCANLAB_ROOT: base, SCANLAB_HOST: "127.0.0.1", SCANLAB_PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  server.stdout.on("data", (d) => log.push(String(d)));
  server.stderr.on("data", (d) => log.push(String(d)));

  if (!(await waitReady())) {
    console.error("rust server failed to start:\n" + log.join("").slice(-1200));
    process.exit(2);
  }

  browser = await chromium.launch({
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
  await direct.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  const directTitle = await direct.title();
  record(directTitle === "Scrybox Scan Lab — scanner", "scanner app title (direct)", directTitle);
  record((await direct.$("#root")) !== null, "scanner app #root present");

  // -- 2. lab page: SSE connects, embedded scanner iframe loads ------------
  const lab = await browser.newPage();
  const sseSeen = [];
  lab.on("request", (r) => {
    if (r.url().includes("/lab/api/stream")) sseSeen.push(r.url());
  });
  await lab.goto(`${BASE}/lab/`, { waitUntil: "domcontentloaded" });
  record((await lab.title()) === "Scrybox Scan Lab", "lab page title");

  let sseLive = false;
  try {
    await lab.waitForFunction(() => document.getElementById("conn")?.textContent === "live",
      null, { timeout: 8000 });
    sseLive = true;
  } catch {
    /* SSE did not report live */
  }
  record(sseLive && sseSeen.length > 0, "lab SSE connected to Rust stream",
    `live=${sseLive} requests=${sseSeen.length}`);

  let iframeLoaded = false;
  let iframeTitle = "";
  try {
    await lab.waitForFunction(() => {
      const f = document.getElementById("app");
      return Boolean(f && f.contentDocument && f.contentDocument.title);
    }, null, { timeout: 10000 });
    const frame = lab.frames().find((fr) => fr !== lab.mainFrame() && fr.url().startsWith(`${BASE}/`));
    iframeTitle = frame ? await frame.title() : "";
    iframeLoaded = iframeTitle === "Scrybox Scan Lab — scanner";
  } catch {
    /* iframe never produced a document */
  }
  record(iframeLoaded, "embedded scanner iframe loaded from Rust endpoint", iframeTitle);

  // -- 3. run lifecycle through the lab UI ---------------------------------
  let started = false;
  let badgeAfterStart = "";
  let activeViaApi = "";
  let stopped = false;
  let badgeAfterStop = "";
  try {
    await lab.fill("#runName", "browser-run");
    await lab.click("#btnStart");
    await lab.waitForFunction(
      () => document.getElementById("runBadge")?.classList.contains("live"),
      null, { timeout: 8000 },
    );
    badgeAfterStart = (await lab.textContent("#runBadge")) ?? "";
    const st = await (await fetch(`${BASE}/lab/api/state`)).json();
    activeViaApi = String(st.active ?? "");
    await lab.click("#btnStop");
    await lab.waitForFunction(
      () => !document.getElementById("runBadge")?.classList.contains("live"),
      null, { timeout: 8000 },
    );
    badgeAfterStop = (await lab.textContent("#runBadge")) ?? "";
    started = true;
  } catch (e) {
    console.log(`  (lifecycle error: ${e})`);
  }
  record(started && /^● \S/.test(badgeAfterStart), "run started via lab UI", badgeAfterStart);
  record(/^\d{8}-\d{6}-browser-run$/.test(activeViaApi), "run active via Rust API", activeViaApi);
  record(started && badgeAfterStop.trim() === "no run", "run stopped via lab UI", badgeAfterStop);

  if (pageErrors.length > 0) {
    console.log(`  (note: ${pageErrors.length} scanner page error(s), e.g. ${pageErrors[0].slice(0, 120)})`);
  }
} catch (err) {
  console.error("browser harness error:", err);
  fail += 1;
} finally {
  await browser?.close().catch(() => {});
  server?.kill("SIGTERM");
  if (base) {
    try {
      fs.rmSync(base, { recursive: true, force: true });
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
