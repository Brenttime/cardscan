#!/usr/bin/env node
'use strict';
// Baseline snapshot for Cardscan (C0).
//
// Records the frozen starting point the swarm measures against: hashes of the
// dependency manifests and the immutable snapshot, plus the current pass/fail
// case names of the test suites that can run on this tree. It never mutates
// the tree and never commits private data. Written for the runbook step
// "Snapshot baseline dependency hashes and current failing/passing cases."
//
// Usage:
//   node bench/baseline.cjs [--out <file>] [--no-tests]
//
// Exit 0 on success. A suite that cannot run (missing node_modules) is recorded
// as "blocked", never silently omitted.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function sha256(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

// Dependency + immutable-input hashes. These must not drift during the swarm.
function dependencyHashes() {
  const files = [
    'package.json',
    'package-lock.json',
    'frontend/package.json',
    'frontend/package-lock.json',
    'SHA256SUMS',
    'snapshot/manifest.json',
    'requirements.txt',
  ];
  const out = {};
  for (const f of files) out[f] = sha256(path.join(ROOT, f));
  return out;
}

// Run one node:test suite and extract per-test results from TAP output.
function runSuite(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) return { suite: relPath, status: 'absent', tests: [] };
  let stdout = '';
  let code = 0;
  try {
    stdout = execFileSync(process.execPath, ['--test', relPath], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SCAN_REC: '', SCAN_INDEX_GZ: '' } });
  } catch (e) {
    code = e.status == null ? 1 : e.status;
    stdout = (e.stdout || '') + (e.stderr || '');
  }
  // node --test prints TAP-like "ok N - name" / "not ok N - name" lines.
  const tests = [];
  const re = /^(ok|not ok)\s+\d+\s+-\s+(.+)$/gm;
  let m;
  while ((m = re.exec(stdout))) tests.push({ status: m[1] === 'ok' ? 'pass' : 'fail', name: m[2].trim() });
  // A suite that failed to load (missing deps) produces no test lines.
  const status = tests.length === 0 ? 'blocked' : code === 0 ? 'pass' : 'fail';
  return { suite: relPath, status, exitCode: code, tests };
}

function main(argv) {
  const outIdx = argv.indexOf('--out');
  const noTests = argv.includes('--no-tests');
  const snapshot = {
    generatedBy: 'bench/baseline.cjs',
    contractVersion: 1,
    node: process.version,
    dependencyHashes: dependencyHashes(),
    suites: [],
  };

  // Always-runnable, dependency-free suites first.
  const systemSuites = ['tests/system/contracts.cjs'];
  // Frontend suites require node_modules; recorded as blocked otherwise.
  const frontendDeps = fs.existsSync(path.join(ROOT, 'frontend', 'node_modules'));
  const frontendSuites = frontendDeps
    ? ['frontend/src/scanlab/scene.test.mjs', 'frontend/src/utils/clientScanWiring.test.js']
    : [];

  if (!noTests) {
    for (const s of [...systemSuites, ...frontendSuites]) snapshot.suites.push(runSuite(s));
    if (!frontendDeps) {
      snapshot.suites.push({ suite: 'frontend/* (node test suites)', status: 'blocked', reason: 'frontend/node_modules absent; run npm run setup' });
    }
  }

  const text = JSON.stringify(snapshot, null, 2) + '\n';
  if (outIdx >= 0 && argv[outIdx + 1]) {
    fs.writeFileSync(argv[outIdx + 1], text);
    process.stdout.write(`wrote baseline to ${argv[outIdx + 1]}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

process.exit(main(process.argv.slice(2)));
