// Scan Lab client. Reads the live stream (/lab/api/stream) of scanner
// telemetry, optional snapshots and shared chat, and drives runs.
const $ = (id) => document.getElementById(id);
const BUDGET = 1000;
let state = { active: null, viewing: null, telemetry: [], events: [], expected: '' };
let es = null;

const api = async (path, opts = {}) => {
  const r = await fetch('/lab/api/' + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hhmmss = (t) => (t ? new Date(t).toLocaleTimeString([], { hour12: false }) + '.' + String(new Date(t).getMilliseconds()).padStart(3, '0') : '');
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const msCls = (v) => (v == null ? 'dim' : v < BUDGET ? 'ok' : v <= 2500 ? 'warn' : 'bad');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// "Name[set num]~guess" | "Name[choose a 1 | b 2]"
function parseHit(h) {
  const m = /^(.*)\[(.*)\](~guess)?$/.exec(h || '');
  if (!m) return { name: h, printing: '' };
  return { name: m[1], printing: m[2], guess: !!m[3], choose: m[2].startsWith('choose ') };
}

// ------------------------------------------------------------- runs
async function refreshRuns() {
  const s = await api('state');
  state.active = s.active;
  $('runBadge').textContent = s.active ? `● ${s.active}` : 'no run';
  $('runBadge').className = 'badge' + (s.active ? ' live' : '');
  const pick = $('runPick');
  pick.innerHTML = '<option value="">— review run —</option>' + s.runs.map((r) => `<option value="${esc(r.id)}">${esc(r.id)}${r.ended ? '' : ' (open)'}</option>`).join('');
  if (s.active && state.viewing !== s.active) await loadRun(s.active);
  else if (!s.active && !state.viewing) await loadChat();
}

async function loadRun(rid) {
  const r = await api('run/' + encodeURIComponent(rid));
  state.viewing = rid;
  state.telemetry = r.telemetry;
  state.events = r.events;
  state.expected = r.expected;
  $('expected').value = r.expected;
  $('runPick').value = rid;
  renderAll();
}

async function loadChat() {
  state.viewing = null; state.telemetry = []; state.expected = '';
  state.events = await api('chat');
  renderAll();
}

$('btnStart').onclick = async () => {
  await $('app').contentWindow.flushLab?.();
  const name = $('runName').value.trim() || 'run';
  const r = await api('run/start', { method: 'POST', body: JSON.stringify({ name, expected: $('expected').value }) });
  state.viewing = null;
  await refreshRuns();
  await loadRun(r.id);
};
$('btnStop').onclick = async () => { await $('app').contentWindow.flushLab?.(); await api('run/stop', { method: 'POST', body: '{}' }); setRec(0); await refreshRuns(); };
$('runPick').onchange = (e) => (e.target.value ? loadRun(e.target.value) : loadChat());
$('btnSaveExp').onclick = async () => {
  if (!state.viewing) return alert('Start or pick a run first.');
  await api(`run/${encodeURIComponent(state.viewing)}/expected`, { method: 'PUT', body: JSON.stringify({ text: $('expected').value }) });
  state.expected = $('expected').value; renderScore();
};

// ------------------------------------------------------------- stream
function connect() {
  es = new EventSource('/lab/api/stream');
  es.onopen = () => { $('conn').textContent = 'live'; $('conn').className = 'ok small'; };
  es.onerror = () => { $('conn').textContent = 'reconnecting…'; $('conn').className = 'warn small'; };
  es.onmessage = (m) => {
    const { kind, data } = JSON.parse(m.data);
    const live = state.viewing && state.viewing === state.active;
    if (kind === 'telemetry' && live) { state.telemetry.push(data); renderPassRow(data, true); renderStats(); renderCards(); renderScore(); }
    else if (kind === 'event') {
      if (live || (!state.viewing && !state.active)) { state.events.push(data); renderChat(); if (data.kind === 'marker') renderPasses(); }
      if (data.kind === 'run-start' || data.kind === 'run-stop') refreshRuns();
    } else if (kind === 'expected' && data.run === state.viewing) { state.expected = data.text; $('expected').value = data.text; renderScore(); }
  };
}

// ------------------------------------------------------------- render
function renderAll() { renderPasses(); renderStats(); renderCards(); renderScore(); renderChat(); }

function passCells(r) {
  const L = r.local || {};
  const hits = (r.hits || []).join(', ');
  const what = hits || (L.title ? `${L.title}${L.printing ? ' [' + L.printing + ']' : ''}` : '') || (L.error || r.error || r.local_error || '');
  const age = r.pres?.age_ms;
  return `<td class="dim">${hhmmss(r.t)}</td><td class="${r.outcome === 'added' ? 'ok' : r.outcome === 'miss' ? 'warn' : r.outcome === 'error' ? 'bad' : ''}">${esc(r.outcome || '')}${r.choice ? ' (picker)' : ''}</td>`
    + `<td>${esc(r.answered_by || '')}</td><td class="small">${esc(L.status || '')}${L.stage != null ? ' s' + L.stage : ''}</td>`
    + `<td>${esc(what)}${r.outcome === 'added' && r.waited_ms != null ? ` <span class="${msCls(r.waited_ms)}">⏱${r.waited_ms}</span>` : ''}</td>`
    + `<td class="${msCls(age)}">${age ?? ''}</td><td class="dim">${r.total_ms ?? ''}</td>`;
}

function renderPassRow(r, prepend) {
  if ($('hideEmpty').checked && r.outcome === 'no-card') return;
  const tr = document.createElement('tr');
  if (r.outcome === 'added') tr.className = 'add';
  tr.innerHTML = passCells(r);
  const tb = $('passes');
  prepend ? tb.prepend(tr) : tb.append(tr);
}

function renderPasses() {
  $('passes').innerHTML = '';
  const marks = state.events.filter((e) => e.kind === 'marker' || e.kind === 'snapshot' || e.kind === 'server-frame');
  const rows = [...state.telemetry.map((r) => ({ t: r.t, r })), ...marks.map((e) => ({ t: e.t, e }))].sort((a, b) => (a.t < b.t ? 1 : -1));
  for (const x of rows.slice(0, 1500)) {
    if (x.r) { renderPassRow(x.r, false); continue; }
    if (x.e.kind === 'snapshot' && x.e.auto) continue;
    const tr = document.createElement('tr'); tr.className = 'mark';
    const label = x.e.kind === 'marker' ? `⚑ ${x.e.label}${x.e.text ? ': ' + x.e.text : ''}` : x.e.kind === 'snapshot' ? `📸 ${x.e.file}` : `server frame ${x.e.ms} ms → ${(x.e.results || []).join(', ')}`;
    tr.innerHTML = `<td class="dim">${hhmmss(x.e.t)}</td><td colspan="6">${esc(label)}</td>`;
    $('passes').append(tr);
  }
}
$('hideEmpty').onchange = renderPasses;

function adds() { return state.telemetry.filter((r) => r.outcome === 'added' && r.mode !== 'hydrate'); }

function renderStats() {
  const a = adds();
  const w = a.map((r) => r.waited_ms).filter((v) => typeof v === 'number');
  const within = w.filter((v) => v < BUDGET).length;
  const srv = a.filter((r) => r.answered_by === 'server').length;
  const picks = a.filter((r) => r.choice || (r.hits || []).some((h) => parseHit(h).choose)).length;
  const misses = state.telemetry.filter((r) => r.outcome === 'miss').length;
  const vid = [...state.telemetry].reverse().find((r) => r.video?.[0])?.video;
  const dev = [...state.telemetry].reverse().find((r) => r.device)?.device;
  $('camInfo').textContent = vid ? `video ${vid.join('×')}${dev?.threads ? ` · ${dev.threads} thr` : ''}${dev?.isolated != null ? (dev.isolated ? ' · isolated' : ' · NOT isolated') : ''}` : '';
  const stat = (v, l, c = '') => `<div class="stat"><b class="${c}">${v ?? '–'}</b><span>${l}</span></div>`;
  $('stats').innerHTML = stat(a.length, 'adds') + stat(w.length ? `${within}/${w.length}` : null, `< ${BUDGET} ms`, w.length && within === w.length ? 'ok' : 'warn')
    + stat(pct(w, 0.5), 'waited p50', msCls(pct(w, 0.5))) + stat(pct(w, 0.9), 'waited p90', msCls(pct(w, 0.9)))
    + stat(w.length ? Math.max(...w) : null, 'waited max', msCls(w.length ? Math.max(...w) : null)) + stat(srv, 'server answers', srv ? 'warn' : '')
    + stat(picks, 'pickers') + stat(misses, 'miss passes');
}

function renderCards() {
  // One row per add, plus passes since the previous add.
  let since = 0; const out = [];
  for (const r of state.telemetry) {
    if (r.mode === 'hydrate') continue;
    if (r.outcome !== 'added') { if (r.outcome !== 'no-card') since++; continue; }
    for (const h of r.hits || []) out.push({ r, h: parseHit(h), since });
    since = 0;
  }
  $('cards').innerHTML = out.reverse().map((x, i) => `<tr><td class="dim">${out.length - i}</td><td>${esc(x.h.name)}</td><td>${esc(x.h.printing)}${x.h.guess ? ' <span class="warn">guess</span>' : ''}</td>`
    + `<td>${esc(x.r.answered_by || '')}</td><td class="${msCls(x.r.waited_ms)}">${x.r.waited_ms ?? ''}</td><td>${x.since}</td><td class="small dim">${esc(x.r.local?.via || '')}</td></tr>`).join('');
}

function parseExpected(text) {
  const out = [];
  for (let line of String(text || '').split('\n')) {
    line = line.trim(); if (!line || line.startsWith('#')) continue;
    let n = 1; const q = /^(\d+)\s*x\s+/i.exec(line); if (q) { n = +q[1]; line = line.slice(q[0].length); }
    const [name, pr] = line.split('|').map((s) => s.trim());
    for (let i = 0; i < n; i++) out.push({ name, printing: (pr || '').toLowerCase().replace(/\s+/g, ' ') });
  }
  return out;
}

function renderScore() {
  const exp = parseExpected(state.expected);
  const got = []; for (const r of adds()) for (const h of r.hits || []) got.push({ r, h: parseHit(h) });
  let ok = 0, wrong = 0, slow = 0, pick = 0, unverified = 0;
  const rows = exp.map((e, i) => {
    const g = got[i];
    if (!g) return `<tr><td>${i + 1}</td><td>${esc(e.name)} ${esc(e.printing)}</td><td class="dim">—</td><td></td><td class="bad">missed / pending</td></tr>`;
    const nameOk = norm(g.h.name) === norm(e.name);
    const prOk = !e.printing || g.h.printing.toLowerCase() === e.printing;
    const w = g.r.waited_ms;
    let v;
    if (g.h.choose) { v = '<span class="warn">picker (unresolved)</span>'; pick++; }
    else if (!nameOk || !prOk) { v = `<span class="bad">WRONG ${!nameOk ? 'card' : 'printing'}</span>`; wrong++; }
    else if (g.h.guess || g.r.guess || !e.printing || !Number.isFinite(w)) {
      v = '<span class="warn">' + (g.h.guess || g.r.guess ? 'guess' : 'missing printing or timing') + '</span>'; unverified++;
    }
    else if (w >= BUDGET) { v = `<span class="warn">correct, slow</span>`; slow++; }
    else { v = '<span class="ok">✓ matched add</span>'; ok++; }
    return `<tr><td>${i + 1}</td><td>${esc(e.name)} <span class="dim">${esc(e.printing)}</span></td><td>${esc(g.h.name)} <span class="dim">${esc(g.h.printing)}</span></td><td class="${msCls(w)}">${w ?? ''}</td><td>${v}</td></tr>`;
  });
  const extra = got.length > exp.length ? got.length - exp.length : 0;
  $('score').innerHTML = rows.join('');
  $('scoreSum').innerHTML = exp.length
    ? `<b class="${ok === exp.length ? 'ok' : 'warn'}">${ok}/${exp.length}</b> matched adds < ${BUDGET} ms · <span class="bad">${wrong} wrong</span> · <span class="warn">${slow} slow</span> · ${pick} pickers · ${unverified} unverified · ${Math.max(0, exp.length - got.length)} missed · <span class="${extra ? 'bad' : ''}">${extra} extra adds (dupes?)</span><br><span class="dim small">Tray timing, not camera-to-ready latency. Alignment is by order of adds; a missed card shifts later rows, so check markers too.</span>`
    : '<span class="dim">No expected list yet.</span>';
}

function renderChat() {
  const box = $('msgs');
  box.innerHTML = state.events.filter((e) => ['note', 'chat', 'marker', 'run-start', 'run-stop'].includes(e.kind)).map((e) => {
    if (e.kind === 'run-start' || e.kind === 'run-stop') return `<div class="msg sys">${hhmmss(e.t)} · ${e.kind} ${esc(e.run)}</div>`;
    const who = e.by === 'totoro' ? '🌱 Totoro' : 'Brent';
    const body = e.kind === 'marker' ? `⚑ <b>${esc(e.label)}</b>${e.text ? ' — ' + esc(e.text) : ''}` : esc(e.text);
    return `<div class="msg ${e.by === 'totoro' ? 'totoro' : 'brent'}"><span class="dim small">${who} · ${hhmmss(e.t)}</span><br>${body}</div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}

// ------------------------------------------------------------- chat/markers
async function sendEvent(kind, extra) { await api('event', { method: 'POST', body: JSON.stringify({ kind, by: 'brent', ...extra }) }); }
$('btnSend').onclick = async () => { const t = $('note').value.trim(); if (!t) return; $('note').value = ''; await sendEvent('chat', { text: t }); };
$('note').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('btnSend').click(); } };
document.querySelectorAll('[data-m]').forEach((b) => (b.onclick = async () => {
  const text = prompt(`${b.textContent} — optional detail (card name, what happened):`, '');
  if (text === null) return;
  await sendEvent('marker', { label: b.dataset.m, text });
  if (state.active) snapshot(false);
}));

// ------------------------------------------------------------- frames
function appVideo() {
  try { return $('app').contentDocument?.querySelector('video'); } catch { return null; }
}
async function snapshot(auto) {
  const v = appVideo();
  if (!v || !v.videoWidth) { if (!auto) alert('No live camera in the app pane. Open Scan Cards and start the camera.'); return; }
  if (!state.active) { if (!auto) alert('Start a run first; snapshots are saved into the run.'); return; }
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
  await fetch(`/lab/api/snapshot?auto=${auto ? 1 : 0}&w=${c.width}&h=${c.height}`, { method: 'POST', body: blob, headers: { 'Content-Type': 'image/jpeg' } });
}
$('btnSnap').onclick = () => snapshot(false);
let recTimer = null;
function setRec(fps) {
  clearInterval(recTimer); recTimer = null; $('recFps').value = String(fps);
  if (fps > 0) recTimer = setInterval(() => snapshot(true), 1000 / fps);
}
$('recFps').onchange = (e) => setRec(+e.target.value);

// A bounded, manually started camera trial. Never clear an existing tray.
$('trial').onclick = async () => {
  const button=$('trial'), child=$('app').contentWindow;
  const doc=child.document, shutter=doc.querySelector('.fs-shutter.is-auto-mode');
  if (!shutter || shutter.disabled || shutter.classList.contains('is-auto') || !doc.querySelector('.fs-tray-empty')) {
    $('buildInfo').textContent='Wait for On-device, select Auto and clear the tray first.'; return;
  }
  button.disabled=true;
  const expected=parseExpected($('expected').value);
  const start=performance.now(), seen=new Map();
  let first=null, ready=[], choices=[];
  const sample=()=>{
    ready=[]; choices=[];
    for (const row of doc.querySelectorAll('.fs-card')) {
      if (!row.querySelector('.fs-card-edit') || row.matches('.is-guessed,.is-failed,.is-pending')) continue;
      const name=row.querySelector('.fs-card-name')?.textContent;
      const printing=row.querySelector('.fs-card-meta')?.textContent;
      const choice=row.classList.contains('is-choice');
      if (!name || (!choice && !/^[a-z0-9]+ · #\S+$/i.test(printing))) continue;
      const qty=Number(row.querySelector('.fs-qty span')?.textContent || 1);
      const key=JSON.stringify([name,printing]);
      if (seen.get(row)?.key!==key || seen.get(row).qty!==qty) seen.set(row,{key,qty,ms:Math.round(performance.now()-start)});
      const ms=seen.get(row).ms;
      if (choice) { choices.push({ms,name,qty}); continue; }
      first ??= {ms,name,printing};
      ready.push({ms,name,printing,qty});
    }
  };
  const observer=new MutationObserver(sample);
  observer.observe(doc.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class']});
  try {
    shutter.click();button.textContent='Testing…';
    await new Promise(resolve=>setTimeout(resolve,8000));
    if (shutter.classList.contains('is-auto')) shutter.click();
    sample();observer.disconnect();
    const rows=doc.querySelectorAll('.fs-card').length;
    const missing=expected.slice(), extra=[];
    for (const card of ready) {
      const index=missing.findIndex(e=>norm(e.name)===norm(card.name) && e.printing && norm(e.printing)===norm(card.printing));
      if(index<0 || card.qty!==1) extra.push(card.name); else missing.splice(index,1);
    }
    const complete=expected.length>0 && !missing.length && !extra.length && rows===ready.length;
    const scene=expected.length ? {matched:expected.length-missing.length,total:expected.length,missing,extra,completeMs:complete?Math.max(...ready.map(c=>c.ms)):null} : null;
    const titles=[...ready,...choices];
    const unmatched=expected.slice();
    const clean=t=>norm(t).replaceAll(' ','');
    for(const card of titles){
      const index=unmatched.findIndex(e=>clean(e.name)===clean(card.name));
      if(index>=0 && card.qty===1) unmatched.splice(index,1);
    }
    const titlesMs=expected.length && !unmatched.length && titles.length===expected.length && rows===titles.length ? Math.max(...titles.map(c=>c.ms)) : null;
    const summary=JSON.stringify({first,rows,ready,choices,titlesMs,scene});
    await child.flushLab?.();
    $('buildInfo').textContent=summary;
    if(state.active)await sendEvent('marker',{label:'trial: shutter to ready row (ms)',text:summary});
  } finally {observer.disconnect();button.textContent='8s trial';button.disabled=false;}
};
let series = false;
$('series').onclick = async () => {
  if (series) { series=false; $('series').textContent='Ending…'; return; }
  if ($('trial').disabled || !$('app').contentDocument?.querySelector('.fs-tray-empty')) {
    $('buildInfo').textContent='Start with an empty Auto tray.';return;
  }
  series=true;
  const doc=$('app').contentDocument;
  const summaries=[];
  try {
    for(let i=1;i<=5 && series && doc===$('app').contentDocument;i++) {
      $('series').textContent=`Stop ${i}/5`;
      if(i>1){
        if(doc.querySelector('.fs-shutter.is-auto')) break;
        doc.querySelector('.fs-tray-head .fs-ghost')?.click();
        await new Promise(r=>setTimeout(r,350));
      }
      if (!series || doc!==$('app').contentDocument || !doc.querySelector('.fs-tray-empty'))break;
      await $('trial').onclick();
      const result=$('buildInfo').textContent;
      if (!result.startsWith('{'))break;
      const {first,rows,scene}=JSON.parse(result);
      summaries.push(scene ? `${scene.matched}/${scene.total} · ${scene.completeMs===null?'incomplete':scene.completeMs+' ms'}` : (first?.ms ?? 'miss')+' ms / '+rows+' rows');
    }
  } finally {
    series=false;$('series').textContent='5× test';
    if(summaries.length)$('buildInfo').textContent=summaries.join(' · ');
  }
};
$('btnReload').onclick = () => $('app').contentWindow.location.reload();
$('btnBuild').onclick = async () => {
  $('buildInfo').textContent = 'building…'; $('btnBuild').disabled = true;
  try {
    const r = await fetch('/lab/api/build', { method: 'POST' }).then((x) => x.json());
    $('buildInfo').textContent = r.ok ? r.log.trim().split('\n').pop() : 'BUILD FAILED (see chat)';
    $('buildInfo').className = r.ok ? 'ok small' : 'bad small';
    if (!r.ok) alert(r.log);
    else $('app').contentWindow.location.reload();
  } finally { $('btnBuild').disabled = false; }
};
$('btnPop').onclick = () => window.open('/', 'scrybox-scan', 'width=1100,height=900');
document.querySelectorAll('nav button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-' + b.dataset.tab));
}));

connect();
refreshRuns();