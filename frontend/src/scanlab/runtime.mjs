// Lab only. The WASM EP copies both models and CPU tensors. Once create()
// finishes it owns its own weights. Do not keep the download buffers until
// the next major worker GC (which can be many frames later).
export function releaseBytes(bytes) {
  bytes.buffer.transfer?.(0);
}

// The reader submits single-use Tensor wrappers over *reusable* input
// slabs. Dispose the wrappers, not the slabs. The CPU outputs are ordinary
// typed arrays copied out of WASM, not borrowed WASM/GPU memory.
export function cpuSession(session) {
  return {
    inputNames: session.inputNames,
    outputNames: session.outputNames,
    async run(feeds) {
      let outputs;
      try {
        outputs = await session.run(feeds);
        const result = {};
        for (const [key, t] of Object.entries(outputs)) result[key] = { data: t.data, dims: t.dims };
        return result;
      } finally {
        for (const t of Object.values(feeds)) t.dispose();
        if (outputs) for (const t of Object.values(outputs)) t.dispose();
      }
    },
  };
}
