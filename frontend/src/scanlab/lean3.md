# Scan Lab: device performance notes

## Camera path

The fast path is negotiated per stream, not inferred from the camera name or
from `getUserMedia` constraints. `drawCamera` needs:

- Little-endian, `VideoFrame(video)` with a known format, `OffscreenCanvas`,
  opaque pixels, no crop, rotation or flip. Coded, visible and video sizes
  must match the requested capture dimensions. The normal long-side cap is
  1920; regional mode can keep a native image through 2560. An input already
  downscaled to fit those caps uses the original draws.
- For the 384×384 probe, `min(width,height)/384` must be below 4. At 2 or
  higher, both dimensions must be even for one exact half-resolution mip.
  Deferred native crops additionally require that mip and a separate native
  frame (long side above 1920 in regional mode).
- Direct packed copy accepts only RGBA or BGRA with RGB matrix, full range,
  IEC 61966-2-1 transfer and BT.709 primaries. BGRA is swizzled. **YUV does
  not need to arrive as RGB.** Other formats request `copyTo` conversion to
  RGBA. In either case the result must be one plane, offset 0 and stride
  `4*width`. Browsers returning the original YUV planes do not qualify.
- A nonuniform calibration frame must match both original canvas draws
  byte-for-byte. On format, color space or dimensions change, calibrate
  again. A mismatch disables the optimization for that configuration.
  Calibration during reader loading is optional; it supplies no evidence.
  Every scan takes a new capture. A blank startup frame cannot validate a
  filter. Unsupported configurations retain the original canvas path.

Chromium on brain, synthetic `MediaStreamTrackGenerator` (not a physical
sensor): I420 and NV12, limited range, BT.709 transfer and primaries, BT.709
or SMPTE 170M matrix, 1280×720, 1920×1080 and 2560×1440. Three changing
frames per combination. Original and candidate full and probe pixels matched
on all 36; 1440p used deferred crops after calibration. Actual device color
conversion, rotation, opaque GPU surfaces and driver support can differ.

## Recognizer

On four-thread WASM only, fold the batch into the spatial extent for
matched pairs of 1×1 convolutions, pointwise GELU and the residual add. The
runtime can schedule larger matrix multiplies rather than one per strip.
Restore the original dimensions before any spatial, reduction or attention
operation. The shape metadata on the skip connection matters: changing
which add is fused changes float32 rounding. `recognizer.test.mjs` checks
initializer content, the winning class and exact softmax probability, and
restoration of the original model on session import failure. Revalidate
numerics and performance when changing ORT versions or the model.

Do not trim zero padding to the visible text width. The first bias already
turns zero input into nonzero features. Global pooling and subsequent
layers propagate the difference into retained steps. The final 120×18710
projection, full normalization and winner extraction are retained. Removing
the whole head in a diagnostic only saved roughly 13 ms for a 4×320 batch
and 12 ms for 2×442 on the original four-thread model. That would no longer
be a recognizer. The large remaining cost is before the projection.
