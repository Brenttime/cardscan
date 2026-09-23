#!/usr/bin/env python
"""cardscan.py — fast MTG card scanner for the INSWAN INS-2 document camera.

Runs a persistent raw-frame stream from the camera (4K, ~5 fps in-process),
tracks card presence + focus sharpness live, and saves a clean, enhanced
card crop the instant you ask.

Keys (live mode):
  SPACE / ENTER   save the sharpest recent frame (crop + enhance, ~200 ms)
  B               burst re-scan: restarts the stream to trigger the camera's
                  autofocus, waits for it to settle, saves the best frame
  A               toggle hands-free auto-capture (fires on focus-peak)
  Q / ESC         quit

Flags:
  --once          wait for a card + settled focus, save, exit (0) / timeout (2)
  --auto          start in hands-free auto-capture mode
  --zone X,Y,W,H  card zone in frame (default tuned for this mount: 1350,630,1030,1200)
  --out DIR       output dir (default: <script_dir>/out)
  --scale F       upscale factor for saved crops (default 1.5)
  --present-thresh N  zone mean-luma below which a card counts present (default 140)
  --sharp-floor N     absolute sharpness floor for auto-capture (default 8)
  --timeout N     --once timeout in seconds (default 20)

Output: <out>/card_<timestamp>_<seq>.jpg + <out>/manifest.json (one line per capture)
"""
import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import time
from collections import deque
from datetime import datetime

import numpy as np
from PIL import Image, ImageEnhance, ImageFilter

# ---------------------------------------------------------------- constants
W, H = 3840, 3104                 # native frame size of the INS-2
FS = W * H * 3                    # raw bytes per frame (rgb24)
DEVICE = "Document Camera"        # dshow friendly name
RING = 3                          # top frames; 3 native RGB frames are ~107 MB
WARMUP_FRAMES = 10                # skip right after stream start (black/garbage)

# ------------------------------------------------------------- environment
def find_ffmpeg():
    p = shutil.which("ffmpeg")
    if p:
        return p
    cands = sorted(glob.glob(os.path.join(
        os.environ.get("LOCALAPPDATA", ""),
        "Microsoft", "WinGet", "Packages", "Gyan.FFmpeg*/*ffmpeg*", "bin", "ffmpeg.exe")))
    if cands:
        return cands[0]
    sys.exit("ffmpeg not found (winget install Gyan.FFmpeg)")

FFMPEG = find_ffmpeg()

# ---------------------------------------------------------------- stream
class Stream:
    """One raw-frame pipe from the camera. Frames are 3840x3104x3 uint8."""
    def __init__(self):
        self.p = subprocess.Popen(
            [FFMPEG, "-hide_banner", "-loglevel", "error",
             "-f", "dshow", "-i", f"video={DEVICE}",
             "-c:v", "rawvideo", "-pix_fmt", "rgb24",
             "-f", "rawvideo", "pipe:1"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.buf = bytearray()

    def next_frame(self, timeout=10.0):
        """Block for the next frame; None on stream end."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            need = FS - len(self.buf)
            chunk = self.p.stdout.read(min(need, 1 << 20))
            if not chunk:
                return None
            self.buf.extend(chunk)
            if len(self.buf) >= FS:
                # Immutable `bytes += chunk` recopied the growing 35 MB frame
                # for every 1 MB pipe read. A bytearray keeps assembly linear.
                view = np.frombuffer(self.buf, dtype=np.uint8, count=FS)
                frame = view.reshape(H, W, 3).copy()
                del view
                del self.buf[:FS]
                return frame
        return None

    def alive(self):
        return self.p.poll() is None

    def close(self):
        try:
            self.p.kill()
        except Exception:
            pass
        try:
            self.p.wait(timeout=2)
        except Exception:
            pass

# ------------------------------------------------------------ fast metrics
def zone_slice(frame, z):
    x, y, w, h = z
    return frame[y:y + h, x:x + w]

def zone_luma(frame, z):
    """Mean luminance of a 4x-downsampled zone. White base ~200+, card ~70-100."""
    g = zone_slice(frame, z)[::4, ::4]
    return float((g[:, :, 0] * 0.299 + g[:, :, 1] * 0.587 + g[:, :, 2] * 0.114).mean())

def sharpness(frame, z):
    """Variance of Laplacian on a 2x-downsampled zone. Higher = more in focus."""
    g = zone_slice(frame, z)[::2, ::2]
    gray = (g[:, :, 0] * 0.299 + g[:, :, 1] * 0.587 + g[:, :, 2] * 0.114)
    c = gray[1:-1, 1:-1]
    lap = c * 4 - (gray[:-2, 1:-1] + gray[2:, 1:-1] + gray[1:-1, :-2] + gray[1:-1, 2:])
    return float((lap * lap).mean())

# ---------------------------------------------------------------- saving
LANCZOS = getattr(Image, "Resampling", Image).LANCZOS

def save_card(frame, z, args, seq):
    """Crop the zone at native 4K, scale + enhance, write JPEG + manifest."""
    t0 = time.time()
    x, y, w, h = z
    crop = np.ascontiguousarray(frame[y:y + h, x:x + w])
    im = Image.fromarray(crop, "RGB")
    if args.scale != 1.0:
        im = im.resize((int(w * args.scale), int(h * args.scale)), LANCZOS)
    if not args.no_enhance:
        im = ImageEnhance.Brightness(im).enhance(1.15)
        im = ImageEnhance.Contrast(im).enhance(1.35)
        im = im.filter(ImageFilter.UnsharpMask(radius=2, percent=110))
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    out = os.path.join(args.out, f"card_{ts}_{seq:03d}.jpg")
    im.save(out, quality=95)
    ms = int((time.time() - t0) * 1000)
    return out, ms

def append_manifest(args, path, sharp):
    mpath = os.path.join(args.out, "manifest.json")
    entries = []
    if os.path.exists(mpath):
        try:
            with open(mpath) as f:
                entries = json.load(f)
            if not isinstance(entries, list):
                entries = []
        except Exception:
            entries = []
    entries.append({
        "file": os.path.basename(path),
        "ts": datetime.now().isoformat(timespec="seconds"),
        "sharpness": round(sharp, 2),
        "zone": list(ZONE),
        "pixels": f"{ZONE[2] * args.scale:.0f}x{ZONE[3] * args.scale:.0f}",
    })
    with open(mpath, "w") as f:
        json.dump(entries, f, indent=2)

# ----------------------------------------------------------- burst rescan
def burst_rescan(args):
    """Open a fresh stream to trigger autofocus and return its best frame.

    The caller closes the live stream first; opening a second DirectShow
    handle while it was still active made this mode fail on exclusive cameras.
    """
    print("\n[burst] restarting stream to trigger autofocus...")
    st = Stream()
    frames = []          # (sharp, frame) — keep top 2 only
    t_end = time.time() + 2.5
    n = 0
    while time.time() < t_end:
        fr = st.next_frame(timeout=2.0)
        if fr is None:
            break
        n += 1
        if n <= WARMUP_FRAMES:
            continue
        s = sharpness(fr, ZONE)
        frames.append((s, fr))
        frames.sort(key=lambda t: -t[0])
        frames = frames[:2]
    st.close()
    if not frames:
        raise RuntimeError("burst produced no frames (camera busy?)")
    frames.sort(key=lambda t: -t[0])
    best_s, best_f = frames[0]
    print(f"[burst] {n - WARMUP_FRAMES} frames, best sharpness {best_s:.1f}")
    return best_f, best_s

# -------------------------------------------------------------- main loop
def main():
    ap = argparse.ArgumentParser(description="Fast MTG card scanner")
    ap.add_argument("--once", action="store_true",
                    help="wait for card + settled focus, save, exit")
    ap.add_argument("--auto", action="store_true",
                    help="start in hands-free auto-capture")
    ap.add_argument("--zone", default="1350,630,1030,1200")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "out"))
    ap.add_argument("--scale", type=float, default=1.5)
    ap.add_argument("--present-thresh", type=float, default=140)
    ap.add_argument("--sharp-floor", type=float, default=8.0)
    ap.add_argument("--timeout", type=float, default=20.0)
    ap.add_argument("--no-enhance", action="store_true")
    args = ap.parse_args()

    global ZONE
    ZONE = tuple(int(v) for v in args.zone.split(","))
    os.makedirs(args.out, exist_ok=True)

    try:
        import msvcrt  # Windows
    except ImportError:
        sys.exit("this scanner is built for Windows (msvcrt keyboard input)")

    def hud(state, present, sharp, peak, fps, ring_best, extra=""):
        card = "CARD " if present else "no card"
        sys.stdout.write(f"\r[{card:<7}] sharp {sharp:6.1f} | peak {peak:6.1f} | "
                         f"ring {ring_best:6.1f} | {fps:3.1f} fps | {state:<14} {extra:<20}\r")
        sys.stdout.flush()

    seq = 0
    auto = args.auto
    st = Stream()
    ring = []                          # (sharp, frame), sorted desc, capped to RING
    peak_win = deque(maxlen=30)        # rolling sharpness window for auto
    auto_held = 0
    auto_armed = True                 # re-arms after a card is removed
    fps_ema = 0.0
    last_t = time.time()
    total = 0
    t_start = time.time()
    camera_retries = 0

    def do_save(fr, sharp, why):
        nonlocal seq
        out, ms = save_card(fr, ZONE, args, seq + 1)
        append_manifest(args, out, sharp)
        seq += 1
        print(f"\n[save #{seq}] {why} in {ms} ms -> {out}")

    try:
        while True:
            if not st.alive():
                camera_retries += 1
                if args.once and camera_retries > 1:
                    sys.exit("[error] camera stream lost; giving up")
                print("\n[warn] camera stream ended; reconnecting in 2 s ...")
                st.close()
                time.sleep(2)
                st = Stream()
                camera_retries = 0 if not args.once else camera_retries
                continue
            fr = st.next_frame(timeout=3.0)
            if fr is None:
                continue
            total += 1
            now = time.time()
            fps_ema = fps_ema * 0.9 + (1 / max(now - last_t, 1e-6)) * 0.1
            last_t = now

            if total <= WARMUP_FRAMES:
                hud("warming up", None, 0, 0, fps_ema, 0)
                continue

            present = zone_luma(fr, ZONE) < args.present_thresh
            sharp = sharpness(fr, ZONE) if present else 0.0
            peak_win.append(sharp)
            peak = max(peak_win)
            if present:
                ring.append((sharp, fr))
                ring.sort(key=lambda t: -t[0])
                del ring[RING:]
                ring_best = ring[0][0]
            else:
                ring.clear()
                ring_best = 0.0
                auto_armed = True

            if args.once:
                if now - t_start > args.timeout:
                    sys.exit("[timeout] no capture within --timeout seconds")
                if present and peak > 0 and sharp >= max(args.sharp_floor, 0.9 * peak):
                    auto_held += 1
                    if auto_held >= 3:
                        do_save(fr, sharp, "auto")
                        return
                else:
                    auto_held = 0
                hud("once: waiting", present, sharp, peak, fps_ema, ring_best)
                continue

            # hands-free auto-capture
            if auto and auto_armed and present and peak > 0 \
                    and sharp >= max(args.sharp_floor, 0.9 * peak):
                auto_held += 1
                if auto_held >= 3:
                    do_save(fr, sharp, "auto")
                    auto_armed = False
                    auto_held = 0
                    ring.clear()
            elif not auto or not present:
                auto_held = 0

            if msvcrt.kbhit():
                key = msvcrt.getch()
                if key in (b"q", b"Q", b"\x1b"):
                    break
                if key in (b" ", b"\r"):
                    if ring:
                        s, f = ring[0]
                        do_save(f, s, "manual")
                    else:
                        print("\n[info] no card in zone to save")
                elif key in (b"b", b"B"):
                    st.close()
                    try:
                        f, s = burst_rescan(args)
                        do_save(f, s, "burst")
                    except RuntimeError as e:
                        print(f"\n[error] {e}")
                    finally:
                        st = Stream()
                        total = 0
                        ring.clear()
                        peak_win.clear()
                elif key in (b"a", b"A"):
                    auto = not auto
                    auto_armed = True
                    auto_held = 0

            state = "auto-armed" if (auto and auto_armed and present) else \
                    ("auto" if auto else "live")
            hud(state, present, sharp, peak, fps_ema, ring_best,
                "A auto:ON" if auto else "")
    except KeyboardInterrupt:
        pass
    finally:
        st.close()
        print(f"\n[done] {seq} card(s) saved to {args.out} "
              f"in {time.time() - t_start:.0f} s total")

if __name__ == "__main__":
    main()
