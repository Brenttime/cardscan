// ONNX Runtime Web copies each CPU output out of WASM. For CTC, of the
// thousands of floats per step we need only the FIRST argmax and its exact
// probability. Run TopK(k=1) *after* the original softmax, on all classes.
// Preserve the original weight span verbatim. protobufjs is supplied by ORT.
import { cpuSession } from './runtime.mjs';
import protobuf from 'protobufjs/minimal.js';
import { fields, foldPointwise } from './pointwise.mjs';

// Leave a small prefix for added layout nodes, keeping the original weight
// span at its current address even when the graph gets longer.
const HEADROOM = 32 * 1024;

function output(w, name, type) {
  // ValueInfoProto: tensor [batch, time, 1].
  w.uint32(98).fork().uint32(10).string(name).uint32(18).fork().uint32(10).fork();
  w.uint32(8).uint32(type).uint32(18).fork();
  w.uint32(10).bytes([]).uint32(10).bytes([]).uint32(10).fork().uint32(8).uint32(1).ldelim();
  w.ldelim().ldelim().ldelim().ldelim();
}

const K = 'scanlab_top_k', PROB = 'scanlab_probability', CLASS = 'scanlab_class';
// A length-delimited response can go straight into the patch buffer. This
// is our own worker allocation, never the Cache API's immutable original.
export async function readRecognizer(response) {
  const size = Number(response.headers.get('content-length'));
  if (!response.body || !Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024 * 1024
    || response.headers.has('content-encoding')) return new Uint8Array(await response.arrayBuffer());
  const bytes = new Uint8Array(new ArrayBuffer(HEADROOM + size + 512), HEADROOM, size);
  const reader = response.body.getReader();
  let pos = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes.set(value, pos);
    pos += value.length;
  }
  if (pos !== size) throw new Error('Incomplete recognizer model');
  return bytes;
}

function patch(model, owned, fold) {
  const graphs = fields(model, 58); // ModelProto.graph (7)
  if (graphs.length !== 1) return null;
  const graph = graphs[0];
  const outputs = fields(graph.value, 98); // GraphProto.output (12)
  if (outputs.length !== 1) return null;
  const out = outputs[0];
  const name = fields(out.value, 10)[0];
  if (!name) return null;
  const input = new TextDecoder().decode(name.value);
  const w = new protobuf.Writer();
  // TensorProto initializer [1], int64, value 1. TopK defaults to the
  // last axis, largest first; ONNX specifies lower indices first on ties.
  w.uint32(42).fork().uint32(8).uint32(1).uint32(16).uint32(7)
    .uint32(56).int64(1).uint32(66).string(K).ldelim();
  w.uint32(10).fork().uint32(10).string(input).uint32(10).string(K)
    .uint32(18).string(PROB).uint32(18).string(CLASS).uint32(34).string('TopK').ldelim();
  output(w, PROB, 1);
  output(w, CLASS, 7);
  const replacement = w.finish();
  const folded = fold ? foldPointwise(graph.value) : null;
  const first = graph.end - graph.value.length;
  const left = folded?.end ?? 0, right = folded?.start ?? graph.value.length;
  if (left > out.start || right < out.end) return null;
  const prefix = folded?.nodes ?? new Uint8Array(0);
  const info = folded?.info ?? new Uint8Array(0);
  const size = prefix.length + right - left + replacement.length - (out.end - out.start) + info.length;
  const header = new protobuf.Writer().uint32(58).uint32(size).finish();
  const length = model.length - (graph.end - graph.start) + header.length + size;
  const before = first + left, after = first + out.start;
  const shift = graph.start + header.length + prefix.length - before;
  const offset = model.byteOffset - shift;
  // Only the small prefix and suffix change. In the owned response case
  // construct those before writing, so an ORT failure is fully reversible.
  const inPlace = owned && offset >= 0 && offset + length <= model.buffer.byteLength;
  const result = inPlace ? new Uint8Array(model.buffer, offset, length) : new Uint8Array(length);
  const sourceHead = inPlace ? model.slice(0, before) : model;
  const sourceTail = inPlace ? model.slice(after) : model.subarray(after);
  result.set(sourceHead.subarray(0, graph.start));
  result.set(header, graph.start);
  result.set(prefix, graph.start + header.length);
  if (!inPlace) result.set(model.subarray(before, after), before + shift);
  let pos = after + shift;
  for (const part of [replacement, sourceTail.subarray(out.end - out.start, right - out.start),
    info, sourceTail.subarray(graph.end - after)]) {
    result.set(part, pos);
    pos += part.length;
  }
  if (inPlace) return { result, undo() { model.set(sourceHead); model.set(sourceTail, after); } };
  return { result };
}

export function withWinners(model, fold = false) {
  return patch(model, false, fold)?.result;
}

// The shared CTC decoder is unchanged. Give it a dense *winning-class*
// alphabet per batch, always retaining blank at zero. Class identity (not
// glyph equality) controls repeats. Non-winning entries cannot win.
export function compactPrediction(probs, indices, dict, chars) {
  const [batch, steps] = probs.dims;
  if (batch * steps !== probs.data.length || probs.data.length !== indices.data.length) {
    throw new Error('Invalid recognizer output shape');
  }
  const ids = new Map([[0, 0]]);
  chars.length = 1;
  chars[0] = dict[0];
  const winners = Uint32Array.from(indices.data, v => {
    const id = Number(v);
    if (!ids.has(id)) { ids.set(id, chars.length); chars.push(dict[id]); }
    return ids.get(id);
  });
  const data = new Float32Array(batch * steps * chars.length).fill(-Infinity);
  for (let i = 0; i < winners.length; i++) data[i * chars.length + winners[i]] = probs.data[i];
  return { data, dims: [batch, steps, chars.length] };
}

export async function createRecognizer(ort, model, opts, dict) {
  let session, reduced;
  try {
    // Single-threaded WASM cannot benefit from wider jobs. Keep the
    // original schedule on all but the validated four-thread backend.
    reduced = patch(model, true, ort.env?.wasm?.numThreads === 4);
    if (reduced) session = await ort.InferenceSession.create(reduced.result, opts);
  } catch {
    // An incompatible ONNX version or unsupported operator: original graph.
    reduced?.undo?.();
  }
  if (!session) return { rec: cpuSession(await ort.InferenceSession.create(model, opts)), chars: dict };
  session = cpuSession(session);
  // Worker reads are serialized. Both paths decode all strips synchronously
  // before the next run, as for the reader's reusable input tensors.
  const chars = [];
  const rec = {
    inputNames: session.inputNames, outputNames: [PROB],
    async run(feeds) {
      const result = await session.run(feeds);
      return { [PROB]: compactPrediction(result[PROB], result[CLASS], dict, chars) };
    },
  };
  return { rec, chars };
}
