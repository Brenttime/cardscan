// On-device card reading for Scan Cards, off the main thread.
//
// Runs shared/clientScan/pipeline.mjs, the same module the Node replay harness
// (client-scan-replay.mjs) validated against saved phone frames. Models and
// the title/printing index are fetched once from
// /scan-assets/ (content-hashed names, served immutable) and kept in the Cache
// API, so a returning phone starts reading without touching the network.
//
// CPU wasm EP only (no jsep/webgpu binaries). Threads only when the page is
// cross-origin isolated (server secheaders.rs: credentialless on Blink/Gecko,
// require-corp on WebKit); otherwise one thread.
import * as ort from 'onnxruntime-web/wasm';
import { propose } from '../scanlab/paper.mjs';
import { recover } from '../scanlab/recovery.mjs';
import { createReader } from '../../../shared/clientScan/pipeline.mjs';
import { buildCharset, loadIndex, normName } from '../../../shared/clientScan/text.mjs';
import { createBridge } from '../engine/host/bridge.mjs';
import { buildCatalogDump } from '../engine/host/catalogDump.mjs';
import { createRustScene } from '../engine/host/rustScene.mjs';
import { selectEngine } from '../engine/host/select.mjs';

ort.env.wasm.wasmPaths = '/ort/';
// Threads need cross-origin isolation (COOP + COEP, server secheaders.rs). Replay
// on saved frames: 2 threads cut matched-read p50 ~30% on a 4-core host and 4
// was no better, so isolated devices with >= 4 cores default to 2. If a
// threaded start fails, clientScan.js retries once in a fresh worker at 1
// thread (scanLoad.js). localStorage 'scan.threads' overrides for A/B tests.
function pickThreads(override) {
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') return 1;
  const n = Number(override);
  if (n >= 1 && n <= 8) return Math.floor(n);
  const cores = self.navigator?.hardwareConcurrency || 1;
  // 2026-10-09 live A/B on the 16-core Windows PC (same Smokestack, CDP-driven,
  // 3 runs each): 2 threads 1.95-2.16 s to added, 4 threads 1.35-1.52 s,
  // 8 threads 1.32-1.52 s. Deep footer stage 1.23 s -> 0.76 s.
  // Same bench: with 4 threads, reading the copyright line on the FIRST look
  // (retroFirst, the default at >= 4 threads) took Smokestack to 0.63-0.83 s.
  // At 2 threads it made first looks 1-2 s (scanspeed4), so it stays off there.
  if (cores >= 8) return 4;
  return cores >= 4 ? 2 : 1;
}
ort.env.wasm.numThreads = 1;

// Set from the load message: '' on the web (same origin), the user's server URL
// in the native app, where relative paths would resolve inside the app bundle.
let ORIGIN = '';
const BASE = '/scan-assets/';
const CACHE = 'scrybox-scan-assets';
let readerPromise = null;
let preferRegion = true;
let pendingReset = false;
let FLAGS = {};
let THREAD_OVERRIDE = null;
// Engine epoch (plan §3 key ownership): advanced BEFORE a reset cancels
// in-flight work, so answers from a dead epoch are stale and never applied.
let engineEpoch = 0;

async function cachedBytes(cache, url, consume) {
  let res = cache ? await cache.match(url) : null;
  if (!res) {
    res = await fetch(ORIGIN + url);
    const type = res.headers.get('content-type') || '';
    if (!res.ok || type.includes('text/html')) throw new Error(`${url} not served (${res.status})`);
    if (cache) await cache.put(url, res.clone()).catch(() => {});
  }
  return consume ? consume(res) : new Uint8Array(await res.arrayBuffer());
}

async function gunzip(bytes) {
  // Served as a .gz file (not Content-Encoding), so decompress here.
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

// Share concurrent picker / probe requests without pinning a failed load.
function onDemand(create) {
  let pending;
  return () => {
    pending ??= create().then(value => {
      create = null; // release the closure over the downloaded bytes
      return value;
    }, err => {
      pending = null;
      throw err;
    });
    return pending;
  };
}

async function detectorSession(bytes, opts) {
  const detector = await ort.InferenceSession.create(bytes, opts);
  if (!import.meta.env.SCAN_LAB) return detector;
  const { cpuSession, releaseBytes } = await import('../scanlab/runtime.mjs');
  releaseBytes(bytes);
  return cpuSession(detector);
}

async function clientIndex(bytes) {
  if (!import.meta.env.SCAN_LAB) return loadIndex(JSON.parse(await gunzip(bytes)));
  const index = await (await import('../scanlab/catalog.mjs')).loadCatalog(bytes);
  (await import('../scanlab/runtime.mjs')).releaseBytes(bytes);
  return index;
}

function singleCardReader(env, getIndex, getDetector) {
  let reader;
  const get = onDemand(async () => {
    const [index, cornelius] = await Promise.all([getIndex(), getDetector()]);
    reader = createReader({ ...env, cornelius, index, fastSettle: !!FLAGS.fastSettle,
      titleGate: !!FLAGS.titleGate, retroFirst: FLAGS.retroFirst ?? ort.env.wasm.numThreads >= 4 });
    return reader;
  });
  return { get, reset: () => reader?.reset() };
}

async function downloadAssets(rustPair) {
  // Revalidated, not refetched: a returning phone gets a 304 and then reads
  // every asset from the Cache API.
  const manifest = await (await fetch(`${ORIGIN}${BASE}manifest.json`, { cache: 'no-cache' })).json();
  const urls = [manifest.index, manifest.rec, manifest.dict].map(n => BASE + n);
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE).catch(() => null) : null;
  if (cache) {
    // Drop assets a newer manifest no longer names.
    for (const req of await cache.keys()) {
      if (!urls.includes(new URL(req.url).pathname)) cache.delete(req);
    }
  }
  const [indexGz, recBytes, dictBytes, cornBytes] = await Promise.all([
    cachedBytes(cache, urls[0]),
    cachedBytes(cache, urls[1], import.meta.env.SCAN_LAB
      ? async res => (await import('../scanlab/recognizer.mjs')).readRecognizer(res)
      : null),
    cachedBytes(cache, urls[2]),
    rustPair ? null : cachedBytes(null, '/models/cornelius.onnx'),
  ]);
  return { manifest, indexGz, recBytes, dictBytes, cornBytes };
}

async function load() {
  const t0 = performance.now();
  const rustPair = import.meta.env.SCAN_LAB && FLAGS.vision === 'rust' && FLAGS.identity === 'rust';
  const { manifest, indexGz, recBytes, dictBytes, cornBytes } = await downloadAssets(rustPair);
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const dictText = new TextDecoder().decode(dictBytes);
  const dict = buildCharset(dictText);
  // Rust scenes don't run the JS detector or use its index. Keep only the
  // compressed snapshot for possible picker expansion or single-card probes.
  let cornSize = 0;
  const getDetector = onDemand(async () => {
    const bytes = cornBytes ?? await cachedBytes(null, '/models/cornelius.onnx');
    cornSize = bytes.length;
    return detectorSession(bytes, opts);
  });
  const getIndex = onDemand(() => clientIndex(indexGz));
  const [{ rec, sceneRec, chars }, rawIndex] = await Promise.all([
    import.meta.env.SCAN_LAB
      ? import('../scanlab/recognizer.mjs').then(m => m.createRecognizer(ort, recBytes, opts, dict))
      : ort.InferenceSession.create(recBytes, opts).then(rec => ({ rec, chars: dict })),
    rustPair ? gunzip(indexGz).then(JSON.parse) : null,
    rustPair ? null : getDetector(),
    rustPair ? null : getIndex(),
  ]);
  if (import.meta.env.SCAN_LAB) {
    const { releaseBytes } = await import('../scanlab/runtime.mjs');
    for (const bytes of [recBytes, dictBytes]) releaseBytes(bytes);
  }
  const regionEnv = { ort, rec, chars };
  const reader = singleCardReader(regionEnv, getIndex, getDetector);
  const rustWanted = import.meta.env.SCAN_LAB && (FLAGS.vision === 'rust' || FLAGS.identity === 'rust');
  const rust = rustWanted ? await initRust({ regionEnv: { ...regionEnv, rec: sceneRec ?? rec }, dictText, rawIndex }) : null;
  let scene = null;
  if (!rust?.scene) {
    await reader.get();
    if (import.meta.env.SCAN_LAB) {
      scene = (await import('../scanlab/scene.mjs')).createScene({ ...regionEnv, index: await getIndex(),
        diagnosticFooters: FLAGS.diagnosticFooters === true });
    }
  }
  // Lab: pay first-inference/JIT costs during camera setup, never submit
  // a camera frame or carry results from warm-up into the reader.
  let warmMs = 0;
  if (FLAGS.labWarm) {
    const start = performance.now();
    const blank = dims => new ort.Tensor('float32', new Float32Array(dims.reduce((a,b) => a*b)), dims);
    if (!rust?.scene) await (await getDetector()).run({ image: blank([1,3,384,384]) });
    await rec.run({ [rec.inputNames[0]]: blank([1,3,48,320]) });
    warmMs = Math.round(performance.now() - start);
  }
  // Which assets this worker actually runs, for scan telemetry: rules out a
  // stale cached index/model when live and replay disagree.
  const info = { warmMs, index: manifest.index, rec: manifest.rec, cornBytes: cornSize, threads: ort.env.wasm.numThreads, threadsOverride: THREAD_OVERRIDE, flags: FLAGS, isolated: !!self.crossOriginIsolated, simd: ort.env.wasm.simd !== false };
  if (rust) {
    info.engine = rust.scene
      ? { mode: 'rust', buildId: rust.abi.build_id, catalog: rust.catalog }
      : { mode: 'js-fallback', fallback: rust.fallback };
  }
  return { reader, scene, regionEnv, getIndex, info, loadMs: Math.round(performance.now() - t0), rust };
}

// Load the bridge glue and wire the Rust scene, or report WHY the Rust
// request fell back. Never throws: every failure mode becomes a recorded
// fallback the read trace carries.
async function initRust({ regionEnv, dictText, rawIndex }) {
  const url = `${ORIGIN}/engine/cardscan_bridge.js`;
  let mod;
  try {
    mod = await import(/* @vite-ignore */ url);
  } catch (err) {
    return { fallback: { code: 'unsupported', detail: `bridge wasm not served at ${url}: ${err?.message || err}` } };
  }
  try {
    await mod.default();
  } catch (err) {
    return { fallback: { code: 'internal', detail: `bridge init failed: ${err?.message || err}` } };
  }
  const bridge = createBridge(mod);
  if (!bridge.available) return { fallback: { code: bridge.handshake.code, detail: bridge.handshake.detail } };
  const selection = selectEngine(
    { vision: FLAGS.vision, identity: FLAGS.identity, provider: FLAGS.provider },
    { visionRust: bridge.roles.vision, identityRust: bridge.roles.identity },
  );
  // The v1 Rust scene proves with identity (B), which only paper layouts
  // prove; a partial Rust request keeps the JS baseline serving that role.
  if (selection.vision !== 'rust' || selection.identity !== 'rust') {
    const fallbacks = selection.fallbacks.length
      ? selection.fallbacks
      : [{
          role: 'vision+identity',
          requested: 'rust scene',
          served: 'js',
          reason: 'the v1 Rust scene serves a read only when both roles are selected; mixed-role runs keep the JS baseline',
        }];
    return { fallback: { requested: { vision: FLAGS.vision, identity: FLAGS.identity, provider: FLAGS.provider }, fallbacks } };
  }
  if (!rawIndex) return { fallback: { code: 'internal', detail: 'rust engine requested but the index was not captured' } };
  const loaded = bridge.identityLoad(buildCatalogDump(rawIndex), dictText);
  if (!loaded.ok) {
    return { fallback: { code: loaded.code, key: loaded.key ?? null, detail: 'catalog dump rejected by the engine' } };
  }
  // The full parse above exists to build the catalog dump; once the engine has
  // proved against it, the scene reads exactly one section of it - the
  // title -> printing-index map, for alternative counts and a picker label
  // (rustScene.mjs). Handing the scene just that map lets the multi-megabyte
  // raw parse fall out of scope here instead of being retained for the whole
  // session. The proof itself is the engine's, from its own catalog; nothing
  // about the reads depends on which JS copy of the catalog is kept.
  const scene = createRustScene({
    bridge,
    env: regionEnv,
    rawIndex: { byTitle: rawIndex.byTitle },
    clock: { now: () => performance.now() },
    currentEpoch: () => engineEpoch,
    isCurrent: (epoch) => epoch === engineEpoch,
    catalog: loaded.value,
  });
  return { scene, bridge, catalog: loaded.value, abi: bridge.handshake.abi };
}

self.onmessage = async (e) => {
  const { type, id } = e.data;
  if (type === 'load') {
    ORIGIN = e.data.base || '';
    if (!readerPromise) { ort.env.wasm.numThreads = pickThreads(e.data.threads); THREAD_OVERRIDE = e.data.threads || null; FLAGS = e.data.flags || {}; }
    readerPromise ||= load();
    try {
      const { loadMs, info } = await readerPromise;
      self.postMessage({ id, ready: true, loadMs, info });
    } catch (err) {
      readerPromise = null;
      self.postMessage({ id, ready: false, error: err?.message || String(err), threads: ort.env.wasm.numThreads });
    }
    return;
  }
  // Applied at the start of the next read rather than immediately, so a read
  // still in flight when auto restarts cannot repopulate state afterwards.
  if (type === 'reset') { pendingReset = true; return; }
  if (import.meta.env.SCAN_LAB && type === 'labPrintings') {
    try {
      const index = await (await readerPromise).getIndex();
      const ids = index.byTitle[normName(e.data.name)] || [];
      const choices = ids.map(i => {
        const [scryfall_id, set_id, number] = index.printings[i];
        return { id: `mtg-${scryfall_id}`, scryfall_id, set_id, number };
      });
      self.postMessage({ id, choices });
    } catch (err) { self.postMessage({ id, error: String(err) }); }
    return;
  }
  if (import.meta.env.SCAN_LAB && type === 'scene') {
    try {
      const { scene, reader, rust } = await readerPromise;
      if (pendingReset) {
        pendingReset = false;
        preferRegion = true;
        // Advance the epoch BEFORE cancelling, so answers in flight from the
        // dead epoch are stale and never applied (plan §3 key ownership).
        engineEpoch += 1;
        if (rust?.scene) { rust.bridge.engineReset(); rust.scene.resetEngine(); }
        else scene.reset();
        reader.reset();
      }
      const { frame, width, height, auto } = e.data;
      const data = rust?.scene ? new Uint8Array(frame) : new Uint8ClampedArray(frame);
      const out = rust?.scene
        ? await rust.scene.scan({ data, width, height }, auto)
        : await scene.scan({ data, width, height }, auto);
      if (out && rust && !rust.scene) {
        // Rust requested but unavailable: the JS baseline served this read.
        // Record WHY — a fallback is never counted as the requested engine.
        out.timings = out.timings || {};
        out.timings.engine = {
          mode: 'js',
          requested: rust.fallback.requested ?? { vision: FLAGS.vision, identity: FLAGS.identity },
          fallbacks: rust.fallback.fallbacks ?? [
            { role: 'vision+identity', requested: 'rust', served: 'js', reason: rust.fallback.detail ?? 'rust engine unavailable' },
          ],
          detail: rust.fallback.detail,
        };
      }
      if (out && !out.probeSingle) reader.reset(); // don't bridge an old single-card presentation
      if (out && out.stale) {
        // A lifecycle reset landed mid-pass: the answers belong to a dead
        // epoch. Report the staleness instead of applying them.
        self.postMessage({ id, error: out.error || 'scan epoch changed' });
        return;
      }
      self.postMessage({ id, out });
    } catch (err) { self.postMessage({ id, error: String(err?.stack || err) }); }
    return;
  }
  // Phase 1: corners from the 384px copy. When there is no card this is the
  // whole answer, and the main thread never reads back the full frame.
  if (type === 'probe') {
    const { small, w, h } = e.data;
    try {
      if (!readerPromise) throw new Error('reader not loaded');
      const reader = await (await readerPromise).reader.get();
      if (pendingReset) { pendingReset = false; preferRegion = true; reader.reset(); }
      const quad = await reader.probe(new Uint8ClampedArray(small), 4, w, h);
      const out = quad ? null : { ok: true, engine: 'client', frame: { width: w, height: h }, candidates: [], results: [], timings: {} };
      const region = (!quad || preferRegion) && e.data.regional ? propose(new Uint8ClampedArray(small), e.data.rw, e.data.rh) : null;
      // Share competing scenes fairly. Neither path transfers identity to the other.
      preferRegion = !region;
      self.postMessage({ id, quad, out, small, region }, [small]);
    } catch (err) {
      self.postMessage({ id, error: err?.message || String(err), small }, [small]);
    }
    return;
  }
  // Phase 2: the full read, reusing the corners phase 1 found for this frame.
  if (type === 'region') {
    try {
      const { regionEnv, getIndex } = await readerPromise;
      const { frame, rw, rh, width, height, ox, oy, region } = e.data;
      const out = await recover({ ...regionEnv, index: await getIndex() }, new Uint8ClampedArray(frame), width, height,
        { ...region, x: region.x - ox, y: region.y - oy }, ox, oy, { width: rw, height: rh });
      self.postMessage({ id, out });
    } catch (err) { self.postMessage({ id, error: String(err) }); }
    return;
  }
  if (type === 'read') {
    const { frame, w, h, quad, requireStill, frameId = null, guess = null } = e.data;
    try {
      if (!readerPromise) throw new Error('reader not loaded');
      const reader = await (await readerPromise).reader.get();
      const out = await reader.read(
        { data: new Uint8ClampedArray(frame), width: w, height: h },
        null, { requireStill, quad, frameId, guess });
      self.postMessage({ id, out, frame }, [frame]);
    } catch (err) {
      self.postMessage({ id, error: err?.message || String(err), frame }, [frame]);
    }
  }
};