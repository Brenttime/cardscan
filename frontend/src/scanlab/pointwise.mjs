// Fold independent strip pixels into one spatial axis around the two
// pointwise convolutions of a residual MLP. The WASM CPU backend otherwise
// schedules one small GEMM per strip. Never fold across a spatial kernel,
// reduction, normalizer, or attention. Keep the residual INSIDE the fold:
// ORT needs the equal symbolic shapes to fuse bias + skip in its original
// float32 order. Merely changing the order of those adds changes scores.
import protobuf from 'protobufjs/minimal.js';

const decoder = new TextDecoder();
const writer = () => new protobuf.Writer();

// Length-delimited protobuf fields, with positions relative to this message.
export function fields(bytes, tag) {
  const r = protobuf.Reader.create(bytes), found = [];
  while (r.pos < r.len) {
    const start = r.pos, field = r.uint32();
    if (field === tag) {
      const value = r.bytes();
      found.push({ start, end: r.pos, value });
    } else r.skipType(field & 7);
  }
  return found;
}
const strings = (msg, tag) => fields(msg, tag).map(f => decoder.decode(f.value));

function integers(msg, tag) {
  const r = protobuf.Reader.create(msg), values = [];
  while (r.pos < r.len) {
    const field = r.uint32();
    if (field === tag) values.push(r.int32());
    else if (field === (tag | 2)) {
      const len = r.uint32(), stop = r.pos + len;
      while (r.pos < stop) values.push(r.int32());
    } else r.skipType(field & 7);
  }
  return values;
}

function pointwise(n) {
  const attrs = new Map(fields(n.value, 42).map(({ value }) => [strings(value, 10)[0], value]));
  const list = key => integers(attrs.get(key), 64).join(); // AttributeProto.ints
  return attrs.size === 5 && attrs.has('group') && integers(attrs.get('group'), 24).join() === '1'
    && ['kernel_shape', 'strides', 'dilations'].every(k => attrs.has(k) && list(k) === '1,1')
    && attrs.has('pads') && list('pads') === '0,0,0,0';
}

const ops = 'Conv Add Identity Identity Div Erf Add Mul Mul Conv Add Identity Add'.split(' ');
function match(nodes, i, dims, uses) {
  const b = nodes.slice(i, i + ops.length);
  if (!ops.every((op, j) => b[j]?.op === op) || !pointwise(b[0]) || !pointwise(b[9])) return;
  const w = dims.get(b[0].args[1]);
  if (!w) return;
  const [expanded, channels] = w;
  // Constant second operands must broadcast identically for every pixel.
  // Numbers refer to prior outputs; -1 is the original residual input.
  const inputs = [
    [-1, [expanded, channels, 1, 1]], [0, [1, expanded, 1, 1]], [1], [2],
    [3, []], [4], [5, []], [3, 6], [7, []], [8, [channels, expanded, 1, 1]],
    [9, [1, channels, 1, 1]], [10], [-1, 11],
  ];
  const input = b[0].args[0];
  for (const [j, expected] of inputs.entries()) {
    const { args, out } = b[j];
    if (j < 12 && uses.get(out) !== (j === 3 ? 2 : 1)) return;
    if (args.length !== expected.length || !expected.every((v, k) => Array.isArray(v)
      ? dims.get(args[k])?.join() === v.join() : args[k] === (v === -1 ? input : b[v].out))) return;
  }
  return { b, input, channels, expanded };
}

// Only synthesize layout ops and shape metadata. Forward attribute bytes
// unchanged; all learned tensors remain in the original initializer span.
function node(w, op, args, out, original) {
  w.uint32(10).fork();
  for (const name of args) w.uint32(10).string(name);
  w.uint32(18).string(out).uint32(34).string(op);
  if (original) {
    for (const a of fields(original, 42)) w.uint32(42).bytes(a.value);
  } else if (op === 'Transpose') {
    w.uint32(42).fork().uint32(10).string('perm').uint32(160).uint32(7);
    for (const v of [1, 0, 2, 3]) w.uint32(64).uint32(v);
    w.ldelim();
  }
  w.ldelim();
}

function packedInfo(w, name, channels, area) {
  // GraphProto.value_info -> tensor(float) [1,C,1,N*H*W]
  w.uint32(106).fork().uint32(10).string(name).uint32(18).fork().uint32(10).fork();
  w.uint32(8).uint32(1).uint32(18).fork();
  for (const d of [1, channels, 1]) w.uint32(10).fork().uint32(8).uint32(d).ldelim();
  w.uint32(10).fork().uint32(18).string(area).ldelim();
  w.ldelim().ldelim().ldelim().ldelim();
}

export function foldPointwise(graph) {
  const weights = fields(graph, 42), info = fields(graph, 106);
  if (!weights.length || !info.length || info.at(-1).end !== graph.length) return;
  const dims = new Map(weights.map(({ value }) => [strings(value, 66)[0], integers(value, 8)]));
  const uses = new Map();
  const nodes = fields(graph, 10).map(({ value, start, end }) => {
    const args = strings(value, 10), outputs = strings(value, 18);
    for (const arg of args) uses.set(arg, (uses.get(arg) || 0) + 1);
    const op = outputs.length === 1 && !strings(value, 58)[0] && strings(value, 34)[0];
    return { op, value, args, out: outputs[0], start, end };
  });
  if (nodes.some((n, i) => n.start !== (nodes[i - 1]?.end ?? 0) || n.out?.startsWith('lab_'))
    || info.some((f, i) => i && f.start !== info[i - 1].end)) return;
  const w = writer(), meta = writer(), replaced = new Set();
  for (let i = 0; i < nodes.length; i++) {
    const block = nodes[i].op === 'Conv' && match(nodes, i, dims, uses);
    if (!block) { w.uint32(10).bytes(nodes[i].value); continue; }
    const { b, input, channels, expanded } = block;
    const p = `lab_${i}_`, packed = p + 'in', area = p + 'a';
    // Int64 reshape target. Restore the exact incoming CNHW dimensions
    // dynamically, including odd widths. No truncation of padded strips.
    w.uint32(42).fork().uint32(8).uint32(4).uint32(16).uint32(7);
    for (const d of [1, channels, 1, -1]) w.uint32(56).int64(d);
    w.uint32(66).string(p + 'dims').ldelim();
    node(w, 'Transpose', [input], p + 't');
    node(w, 'Shape', [p + 't'], p + 'shape');
    node(w, 'Reshape', [p + 't', p + 'dims'], packed);
    packedInfo(meta, packed, channels, area);
    for (const [j, n] of b.entries()) {
      const last = j === b.length - 1;
      node(w, n.op, n.args.map(a => a === input ? packed : a), last ? p + 'sum' : n.out, n.value);
      if (!last) {
        replaced.add(n.out);
        packedInfo(meta, n.out, j < 9 ? expanded : channels, area);
      }
    }
    node(w, 'Reshape', [p + 'sum', p + 'shape'], p + 'back');
    node(w, 'Transpose', [p + 'back'], b.at(-1).out);
    i += b.length - 1;
  }
  if (!replaced.size) return;
  for (const { value } of info) {
    if (!replaced.delete(strings(value, 10)[0])) meta.uint32(106).bytes(value);
  }
  if (replaced.size) return;
  return { nodes: w.finish(), end: nodes.at(-1).end, info: meta.finish(), start: info[0].start };
}
