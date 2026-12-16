#!/usr/bin/env python3
"""Generate deterministic synthetic parity frames from a real capture.

Pure standard library (the CI container has no numpy/PIL). Every output is a
byte-identical function of the inputs, so acceptance runs are reproducible:

  blank.rgba    uniform mid-grey, no card anywhere        -> expect 0 regions
  dark.rgba    near-black frame, no legible borders       -> expect 0 regions
  glare.rgba    real frame + a bright specular disk       -> parity only
  shifted.rgba  real frame translated (+41, -27) px       -> parity + count
  rotated.rgba  real frame rotated 90 deg clockwise       -> parity + count

Usage: make_frames.py --source <final.rgba> --width W --height H --out DIR
"""
import argparse
import os
import sys

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--source', required=True)
    ap.add_argument('--width', type=int, required=True)
    ap.add_argument('--height', type=int, required=True)
    ap.add_argument('--out', required=True)
    args = ap.parse_args()

    with open(args.source, 'rb') as f:
        src = f.read()
    w, h = args.width, args.height
    if len(src) != w * h * 4:
        print(f'source is {len(src)} bytes, expected {w * h * 4}', file=sys.stderr)
        return 2
    os.makedirs(args.out, exist_ok=True)

    def write(name, data):
        path = os.path.join(args.out, name)
        with open(path, 'wb') as f:
            f.write(data)
        print(f'wrote {path} ({len(data)} bytes)')

    # blank / dark: uniform frames.
    write('blank.rgba', bytes([128, 128, 128, 255]) * (640 * 480))
    dark = bytearray(bytes([16, 16, 16, 255]) * (640 * 480))
    write('dark.rgba', bytes(dark))

    # glare: add a bright specular disk over the real capture (bbox only).
    cx, cy, radius = 1500, 700, 180
    glare = bytearray(src)
    r2 = radius * radius
    for y in range(max(0, cy - radius), min(h, cy + radius + 1)):
        row = y * w * 4
        for x in range(max(0, cx - radius), min(w, cx + radius + 1)):
            if (x - cx) ** 2 + (y - cy) ** 2 <= r2:
                o = row + x * 4
                for c in range(3):
                    v = glare[o + c] + 60
                    glare[o + c] = 255 if v > 255 else v
    write('glare.rgba', bytes(glare))

    # shifted: translate by (+41, -27), black fill outside the source.
    black = bytes([0, 0, 0, 255])
    dx, dy = 41, -27
    shifted = bytearray(black * (w * h))
    for y in range(h):
        sy = y - dy
        if not (0 <= sy < h):
            continue
        src_row = src[sy * w * 4:(sy + 1) * w * 4]
        if dx >= 0:
            dst = y * w * 4 + dx * 4
            run = src_row[:min(w - dx, w) * 4]
            shifted[dst:dst + len(run)] = run
        else:
            cut = (-dx) * 4
            dst = y * w * 4
            shifted[dst:dst + (w + dx) * 4] = src_row[cut:]
    write('shifted.rgba', bytes(shifted))

    # rotated: 90 degrees clockwise. New dims: width' = h, height' = w.
    # src(x, y) -> dst(new_x = h - 1 - y, new_y = x).
    rot = bytearray(black * (h * w))
    for y in range(h):
        base = y * w * 4
        for x in range(w):
            o = base + x * 4
            do = (x * h + (h - 1 - y)) * 4
            rot[do:do + 4] = src[o:o + 4]
    write('rotated.rgba', bytes(rot))
    return 0

if __name__ == '__main__':
    sys.exit(main())
