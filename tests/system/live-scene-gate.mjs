// Live lab smoke gate, not a percentile benchmark. Usage: node live-scene-gate.mjs RUN_DIR
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const dir = process.argv[2];
const lines = file => readFileSync(join(dir, file), 'utf8').trim().split(/\r?\n/).filter(Boolean);
const norm = text => text.toLowerCase().replace(/[·#\s]/gu, '');
const expected = lines('expected.txt').map(line => {
  const parts = line.split('|').map(norm);
  assert.ok(parts.length === 2 && parts.every(Boolean), 'require title and printing');
  return parts.join('|');
});
assert.ok(expected.length > 0);
const events = lines('events.jsonl').map(JSON.parse);
assert.equal(events.at(-1).kind, 'run-stop', 'require completed run');
const trials = events.filter(e => e.kind === 'marker' && e.label === 'trial: shutter to ready row (ms)').map(e => JSON.parse(e.text));
assert.ok(trials.length >= 5, 'require at least five trials');
const telemetry = lines('telemetry.jsonl').map(JSON.parse);
assert.ok(telemetry.some(e => e.mode === 'auto') && telemetry.every(e => e.device?.engine?.mode === 'rust' && ['auto', 'hydrate'].includes(e.mode) && e.build === telemetry[0].build && e.build), 'require one Rust Auto build');
const results = trials.map(t => {
  const missing = [...expected];
  let extra = 0;
  for (const card of t.ready) {
    const i = missing.indexOf(`${norm(card.name)}|${norm(card.printing)}`);
    if (i < 0 || card.qty !== 1) extra++;
    else missing.splice(i, 1);
    assert.ok(Number.isFinite(card.ms) && card.ms >= 0);
  }
  const complete = !missing.length && !extra && !t.choices.length && t.rows === expected.length;
  const ms = complete ? Math.max(...t.ready.map(c => c.ms)) : null;
  assert.equal(t.scene?.completeMs, ms, 'independent score disagrees with lab');
  return { exact: expected.length - missing.length, extra, choices: t.choices.length, ms, pass: complete && ms < 1000 };
});
console.log(JSON.stringify({ build: telemetry[0].build, cards: expected.length, results }));
if (!results.every(r => r.pass)) process.exitCode = 1;
