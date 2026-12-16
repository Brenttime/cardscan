// Acceptance runner: on identical pixels, the Rust detector must agree with
// the JavaScript control at every stage (pyramid, traces, inspection,
// selection) and end-to-end (region count and geometry), on the three real
// captures and the synthetic negative/shifted/rotated cases.
//
//   node accept.mjs [--root <a-dir>] [--keep]
//
// Exits non-zero on ANY failure, including missing fixtures: missing required
// inputs fail acceptance, they never skip it.
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const root = rootIdx >= 0 ? resolve(args[rootIdx + 1]) : resolve(join(here, '../../..'));
const frames = join(root, 'frames');
const parityFrames = join(here, 'frames');
const rawLocate = process.env.CARDSCAN_RAW_LOCATE
  ?? join(root, 'target-raw/release/cardscan-vision-raw-locate');
const parityDump = process.env.CARDSCAN_PARITY_DUMP
  ?? join(root, 'target-raw/release/cardscan-vision-parity-dump');
const runJs = join(here, '../raw-locate/run-js.mjs');
const jsTrace = join(here, 'js-trace.mjs');

const failures = [];
const note = (msg) => {
  failures.push(msg);
  console.error(`FAIL: ${msg}`);
};

// (name, rgba path, width, height, stride, expected JS count or null,
//  expectRustEqJs)
const cases = [
  ['dec15', join(frames, 'dec15.rgba'), 2560, 1440, 10240, 3, true],
  ['multi', join(frames, 'multi.rgba'), 2560, 1440, 10240, 3, true],
  ['final', join(frames, 'final.rgba'), 2560, 1440, 10240, 3, true],
  ['blank', join(parityFrames, 'blank.rgba'), 640, 480, 2560, 0, true],
  ['dark', join(parityFrames, 'dark.rgba'), 640, 480, 2560, 0, true],
  ['glare', join(parityFrames, 'glare.rgba'), 2560, 1440, 10240, null, true],
  ['shifted', join(parityFrames, 'shifted.rgba'), 2560, 1440, 10240, null, true],
  ['rotated', join(parityFrames, 'rotated.rgba'), 1440, 2560, 5760, null, true],
];

function run(cmd, argv, what) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) {
    note(`${what} exited ${r.status}: ${(r.stderr || '').slice(0, 400)}`);
    return null;
  }
  return r.stdout;
}

const work = mkdtempSync(join(tmpdir(), 'cardscan-accept-'));
const summary = [];
try {
  for (const [name, rgba, w, h, stride, expected, eqJs] of cases) {
    if (!existsSync(rgba)) {
      note(`${name}: required fixture missing: ${rgba}` +
        (name === 'blank' || name === 'dark' || name === 'glare' || name === 'shifted' || name === 'rotated'
          ? ' (run tests/vision/parity/make_frames.py first)' : ''));
      continue;
    }
    const t0 = Date.now();
    // 1. Stage parity: JS control vs Rust dump.
    const jsStage = run('node', [jsTrace, rgba, String(w), String(h)], `${name} js-trace`);
    const rustStage = run(parityDump, [rgba, String(w), String(h), String(stride)], `${name} parity-dump`);
    if (jsStage && rustStage) {
      const jsPath = join(work, `${name}-js.json`);
      const rustPath = join(work, `${name}-rust.json`);
      writeFileSync(jsPath, jsStage);
      writeFileSync(rustPath, rustStage);
      const cmp = run('node', [join(here, 'compare.mjs'), jsPath, rustPath], `${name} compare`);
      if (cmp === null) note(`${name}: stage parity comparison failed`);
    }
    // 2. End-to-end: JS detector vs Rust locate.
    const jsOut = run('node', [runJs, rgba, String(w), String(h)], `${name} run-js`);
    const rustOut = run(rawLocate, [rgba, String(w), String(h), String(stride)], `${name} raw-locate`);
    if (jsOut && rustOut) {
      const js = JSON.parse(jsOut);
      const rust = JSON.parse(rustOut);
      if (rust.regions === undefined && rust.locate === 'err') {
        note(`${name}: rust locate errored: ${rustOut.slice(0, 200)}`);
      } else {
        if (expected !== null && js.region_count !== expected) {
          note(`${name}: JS control found ${js.region_count} regions, expected ${expected}`);
        }
        if (eqJs && js.region_count !== rust.region_count) {
          note(`${name}: region count js=${js.region_count} rust=${rust.region_count}`);
        }
        // Geometry: compare sorted bounds (orientation may rotate corner
        // order, bounds are order-invariant).
        const bjs = js.regions.map((r) => [r.bounds.x, r.bounds.y, r.bounds.w, r.bounds.h])
          .map((b) => b.join(',')).sort();
        const brut = rust.regions.map((r) => {
          const xs = r.quad.map((p) => p.x);
          const ys = r.quad.map((p) => p.y);
          const x = Math.min(...xs), y = Math.min(...ys);
          return [x, y, Math.max(...xs) - x, Math.max(...ys) - y].join(',');
        }).sort();
        if (eqJs && bjs.length === brut.length) {
          for (let i = 0; i < bjs.length; i += 1) {
            const a = bjs[i].split(',').map(Number);
            const b = brut[i].split(',').map(Number);
            for (let k = 0; k < 4; k += 1) {
              if (Math.abs(a[k] - b[k]) > 0.05) {
                note(`${name}: region ${i} bounds[${k}] js=${a[k]} rust=${b[k]}`);
              }
            }
          }
        }
        summary.push({
          name,
          js_regions: js.region_count,
          rust_regions: rust.region_count,
          ms: Date.now() - t0,
        });
        console.log(`ok ${name}: js=${js.region_count} rust=${rust.region_count} (${Date.now() - t0}ms)`);
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length === 0) {
  console.log(JSON.stringify({ pass: true, cases: summary }, null, 2));
} else {
  console.log(JSON.stringify({ pass: false, failures, cases: summary }, null, 2));
  process.exit(1);
}
