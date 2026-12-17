// Run R5 unchanged, including its fresh camera-only control and 30 s Auto
// sampling. Also observe both Chromium trees throughout startup and teardown.
// Linux, one measurement at a time. No GC, browser flags or app instrumentation.
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');

assert.ok(process.env.SCANCAN_EVIDENCE && process.env.SCANCAN_FIXTURE && process.env.SCANCAN_ORIGIN,
  'set SCANCAN_ORIGIN, SCANCAN_FIXTURE and SCANCAN_EVIDENCE');
const child = spawn(process.execPath, [path.join(__dirname, '../r5-memory/pss.cjs')], { stdio: 'inherit' });

function children(pid) {
  try {
    // Chromium can start subprocesses off the main thread too.
    const { readdirSync } = require('node:fs');
    const tasks = `/proc/${pid}/task`;
    return readdirSync(tasks).flatMap(tid => {
      try { return readFileSync(`${tasks}/${tid}/children`, 'utf8').match(/\d+/g) || []; }
      catch { return []; } // tab or thread already closed
    });
  } catch { return []; }
}

function treeKiB(pid) {
  let total = 0;
  try {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    total = Number(text.match(/^Pss:\s+(\d+) kB/m)[1]);
  } catch { return 0; }
  for (const sub of children(pid)) total += treeKiB(sub);
  return total;
}

const peaks = new Map();
const timer = setInterval(() => {
  for (const pid of children(child.pid)) {
    const sample = treeKiB(pid);
    if (sample) peaks.set(pid, Math.max(peaks.get(pid) || 0, sample));
  }
}, 100);
child.on('exit', code => {
  clearInterval(timer);
  assert.equal(code, 0, 'R5 measurement failed');
  assert.equal(peaks.size, 2, 'expected just the camera and scanner Chromium processes');
  const [cameraPeakKiB, browserPeakKiB] = peaks.values();
  console.log(JSON.stringify({ cameraPeakKiB, browserPeakKiB, intervalMs: 100 }));
});
