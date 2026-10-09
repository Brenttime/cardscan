#!/usr/bin/env python
"""Local recognition backend for the browser-owned MTG card scanner.

The page acquires a user-selected camera with getUserMedia(), displays it in a
<video>, and POSTs JPEG frames to /api/scan-image. The server dynamically finds
and rectifies the card, recognizes its title with resident PP-OCRv6, resolves
it against the local Scryfall index, and records only confident results. Auto
requests receive server-side two-frame stability and duplicate suppression.
The complete warm processing path has a hard 0.9 s deadline.

The server does not open a camera by default. Legacy DirectShow/ffmpeg capture
is still available with --server-camera.

Run:  python server.py [port]
"""
import argparse
import base64
import csv
import difflib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import unicodedata
from collections import Counter, OrderedDict, defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from PIL import Image, ImageEnhance, ImageFilter, ImageOps
import requests

try:
    import cv2
except ImportError:
    cv2 = None

try:
    from rapidocr import RapidOCR
    from rapidocr.ch_ppocr_rec.typings import TextRecInput
except ImportError:
    RapidOCR = None
    TextRecInput = None

try:
    from rapidfuzz import fuzz as rapidfuzz_fuzz
    from rapidfuzz import process as rapidfuzz_process
except ImportError:
    rapidfuzz_fuzz = rapidfuzz_process = None

APP_DIR = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(APP_DIR, "out")
HISTORY_DIR = os.path.join(APP_DIR, "history")
DATA_DIR = os.path.join(APP_DIR, "data")
CARD_IMAGE_DIR = os.path.join(DATA_DIR, "card_images")
HISTORY_JSON = os.path.join(HISTORY_DIR, "history.json")
ORACLE_JSON = os.path.join(DATA_DIR, "oracle_index.json")
ORACLE_TITLES_JSON = os.path.join(DATA_DIR, "oracle_titles.json")
ORACLE_META_JSON = os.path.join(DATA_DIR, "oracle_index.meta.json")
PRINTING_JSON = os.path.join(DATA_DIR, "printing_index.json")
PRINTING_META_JSON = os.path.join(DATA_DIR, "printing_index.meta.json")
TESS = r"C:\Program Files\Tesseract-OCR\tesseract.exe"

RING_SIZE = 30            # recent native JPEG frames; resolution-independent
AUTO_SAME_SIM = 0.60      # art-region gate: tested cross-card max 0.501
NAME_MATCH_MIN = 0.90     # strict: a silent retry is better than a wrong card
OCR_FAST_ACCEPT = 0.82    # Tesseract fallback fast-stage acceptance
SCAN_DEADLINE_S = 0.90    # hard processing deadline; UI publication stays <1 s
FP_WH = (64, 48)          # transient artwork fingerprint resolution
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
LANCZOS = getattr(Image, "Resampling", Image).LANCZOS

# Tesseract otherwise starts several OpenMP workers per process. The scanner
# deliberately runs independent OCR variants concurrently, so one worker per
# process is faster and avoids CPU oversubscription on fallback scans.
os.environ.setdefault("OMP_THREAD_LIMIT", "1")

os.makedirs(OUT_DIR, exist_ok=True)
os.makedirs(HISTORY_DIR, exist_ok=True)
os.makedirs(CARD_IMAGE_DIR, exist_ok=True)

# Reuse the diagnostic-image worker instead of creating and tearing down one
# executor thread for every scan. The thread starts lazily on first use.
_SAVE_EXECUTOR = ThreadPoolExecutor(max_workers=1,
                                    thread_name_prefix="cardscan-save")
_REFERENCE_EXECUTOR = ThreadPoolExecutor(max_workers=4,
                                         thread_name_prefix="cardscan-reference")
# ONNX recognition is serialized internally; reject overlapping full scans
# before they both decode and allocate multi-megapixel frames just to queue.
_SCAN_LOCK = threading.Lock()
_SCENE_LOCK = threading.Lock()
_SCENE_ACTIVE_UNTIL = 0.0
_CARD_IMAGE_LOCKS = tuple(threading.Lock() for _ in range(32))
_REFERENCE_LOCK = threading.Lock()
_REFERENCE_DOWNLOADS = set()
_REFERENCE_FEATURES = OrderedDict()
_REFERENCE_ORB = (cv2.ORB_create(nfeatures=4000, fastThreshold=8)
                  if cv2 is not None else None)

# ---------------------------------------------------------------- utils
def log(*a):
    print("[cardscan]", *a, flush=True)

def now_ts():
    return datetime.now().strftime("%Y%m%d_%H%M%S")


def reserve_scene(seconds=15.0):
    global _SCENE_ACTIVE_UNTIL
    with _SCENE_LOCK:
        _SCENE_ACTIVE_UNTIL = time.monotonic() + seconds


def release_scene():
    global _SCENE_ACTIVE_UNTIL
    with _SCENE_LOCK:
        _SCENE_ACTIVE_UNTIL = 0.0


def scene_active():
    with _SCENE_LOCK:
        return time.monotonic() < _SCENE_ACTIVE_UNTIL


def gray_of(im):
    """Full-resolution uint8 grayscale without a 4× float-frame copy."""
    return np.asarray(ImageOps.grayscale(im), dtype=np.uint8)

# ------------------------------------------------------------ card detection
# A modern MTG card has a dark outer border ring and bright interior regions
# (name banner, type line, text box). The robust signal is therefore the
# bright interior seen as "holes" inside the dark: they stay card-shaped
# whether or not the card's dark border merges with surrounding darkness
# (keyboard, shadow, dark card art all do that). Each candidate card box
# derived from a hole is verified by sampling its predicted border ring: a
# real card has a dark ring, a false one (holder pocket, desk) does not.
CARD_AR = 0.716          # standard MTG card width / height
_HOLE_BRIGHT = 140       # gray above this = bright card-face material
_DETECT_MAX_DIM = 960    # bounded detector plane, independent of source size


def _connected_component_stats(mask):
    """Return (x, y, width, height, area) for four-connected components."""
    if cv2 is None:
        raise RuntimeError("OpenCV is required for card detection")
    _count, _labels, stats, _centroids = cv2.connectedComponentsWithStats(
        mask.view(np.uint8), connectivity=4, ltype=cv2.CV_32S)
    return stats[1:]


def _order_card_quad(points):
    """Order four image points as portrait top-left/right/bottom-right/left."""
    points = np.asarray(points, dtype=np.float32)
    sums = points.sum(axis=1)
    diffs = np.diff(points, axis=1).ravel()
    ordered = np.array([
        points[np.argmin(sums)], points[np.argmin(diffs)],
        points[np.argmax(sums)], points[np.argmax(diffs)],
    ], dtype=np.float32)
    out_w = max(np.linalg.norm(ordered[1] - ordered[0]),
                np.linalg.norm(ordered[2] - ordered[3]))
    out_h = max(np.linalg.norm(ordered[2] - ordered[1]),
                np.linalg.norm(ordered[3] - ordered[0]))
    if out_w > out_h:
        ordered = np.array(
            [ordered[3], ordered[0], ordered[1], ordered[2]],
            dtype=np.float32)
    return ordered


def _expand_card_quad(quad, side=0.015, top=0.01, bottom=0.07):
    """Expand a bright-face quadrilateral to include dark border/footer."""
    tl, tr, br, bl = _order_card_quad(quad)
    top_edge = tr - tl
    bottom_edge = br - bl
    left_edge = bl - tl
    right_edge = br - tr
    return np.array([
        tl - side * top_edge - top * left_edge,
        tr + side * top_edge - top * right_edge,
        br + side * bottom_edge + bottom * right_edge,
        bl - side * bottom_edge + bottom * left_edge,
    ], dtype=np.float32)


def _warp_card_quad(image, quad):
    """Perspective-warp an arbitrary-angle card quadrilateral upright."""
    ordered = _order_card_quad(quad)
    out_w = round(max(np.linalg.norm(ordered[1] - ordered[0]),
                      np.linalg.norm(ordered[2] - ordered[3])))
    out_h = round(max(np.linalg.norm(ordered[2] - ordered[1]),
                      np.linalg.norm(ordered[3] - ordered[0])))
    if out_w < 40 or out_h < 60:
        raise ValueError("card quadrilateral is too small")
    destination = np.array([
        [0, 0], [out_w - 1, 0],
        [out_w - 1, out_h - 1], [0, out_h - 1],
    ], dtype=np.float32)
    transform = cv2.getPerspectiveTransform(ordered, destination)
    rgb = (np.asarray(image.convert("RGB"))
           if isinstance(image, Image.Image) else np.asarray(image))
    warped = cv2.warpPerspective(
        rgb, transform, (out_w, out_h), flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE)
    return Image.fromarray(warped)


def _rotated_scene_candidates(segmentation, step, full_width, full_height):
    """Find complete cards rotated too far for axis-aligned title geometry."""
    frame_area = segmentation.shape[0] * segmentation.shape[1]
    mask = (segmentation > _HOLE_BRIGHT).astype(np.uint8) * 255
    mask = cv2.morphologyEx(
        mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    contours, _ = cv2.findContours(
        mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    candidates = []
    for contour in contours:
        area = float(cv2.contourArea(contour))
        rect = cv2.minAreaRect(contour)
        (_cx, _cy), (rw, rh), angle = rect
        if min(rw, rh) <= 0:
            continue
        short, long = sorted((rw, rh))
        aspect = short / long
        rect_area = rw * rh
        fill = area / rect_area
        if (not (0.62 <= aspect <= 0.82)
                or not (0.03 * frame_area <= rect_area <= 0.20 * frame_area)
                or fill < 0.70):
            continue
        long_angle = angle if rw >= rh else angle + 90.0
        correction = (90.0 + long_angle if long_angle < 0
                      else long_angle - 90.0)
        if abs(correction) < 15.0 or abs(correction) > 75.0:
            continue
        ordered = _expand_card_quad(cv2.boxPoints(rect)) * step
        ordered[:, 0] = np.clip(ordered[:, 0], 0, full_width - 1)
        ordered[:, 1] = np.clip(ordered[:, 1], 0, full_height - 1)
        x0, y0 = np.floor(ordered.min(axis=0)).astype(int)
        x1, y1 = np.ceil(ordered.max(axis=0)).astype(int)
        candidates.append({
            "box": [int(x0), int(y0), int(x1 - x0), int(y1 - y0)],
            "quad": [[round(float(x), 1), round(float(y), 1)]
                     for x, y in ordered],
            "score": round(4.25 + 0.15 * min(fill, 1.0), 3),
            "source": "rotated", "anchor": "bright-face",
            "rotation": round(float(correction), 1),
        })
    return candidates


def _chroma_scene_candidates(image, image_array=None):
    """Recover saturated full-art cards that have no bright rules-box hole."""
    step = max(1, int(np.ceil(max(image.size) / _DETECT_MAX_DIM)))
    rgb = (np.asarray(image.convert("RGB")) if image_array is None
           else image_array)[::step, ::step]
    red = rgb[:, :, 0].astype(np.int16)
    green = rgb[:, :, 1].astype(np.int16)
    blue = rgb[:, :, 2].astype(np.int16)
    mask = ((red > green + 15) & (red > blue + 10) & (red > 45))
    mask = mask.astype(np.uint8) * 255
    mask = cv2.morphologyEx(
        mask, cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
    mask = cv2.morphologyEx(
        mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    contours, _ = cv2.findContours(
        mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    frame_area = mask.shape[0] * mask.shape[1]
    candidates = []
    for contour in contours:
        area = float(cv2.contourArea(contour))
        rect = cv2.minAreaRect(contour)
        (_cx, _cy), (rw, rh), angle = rect
        if min(rw, rh) <= 0:
            continue
        short, long = sorted((rw, rh))
        rect_area = rw * rh
        fill = area / rect_area
        relative_area = rect_area / frame_area
        aspect = short / long
        full_face = (0.62 <= aspect <= 0.86
                     and 0.025 <= relative_area <= 0.10 and fill >= 0.50)
        art_anchor = (0.78 <= aspect <= 0.92
                      and 0.018 <= relative_area < 0.028 and fill >= 0.45)
        if not full_face and not art_anchor:
            continue
        if art_anchor and not full_face:
            # A nearby hand can merge with a warm/red card border while the
            # artwork remains a clean component. Infer standard card geometry
            # from the art width (≈88% of card width) and its vertical center
            # (≈36% of card height), preserving title and physical footer.
            theta = np.deg2rad(angle + 90.0)
            horizontal = np.array(
                [np.cos(theta), np.sin(theta)], dtype=np.float32)
            vertical = np.array(
                [-np.sin(theta), np.cos(theta)], dtype=np.float32)
            card_w = long / 0.88
            card_h = card_w / CARD_AR
            center = np.array(rect[0], dtype=np.float32) + 0.14 * card_h * vertical
            ordered = np.array([
                center - 0.5 * card_w * horizontal - 0.5 * card_h * vertical,
                center + 0.5 * card_w * horizontal - 0.5 * card_h * vertical,
                center + 0.5 * card_w * horizontal + 0.5 * card_h * vertical,
                center - 0.5 * card_w * horizontal + 0.5 * card_h * vertical,
            ], dtype=np.float32) * step
        else:
            ordered = _expand_card_quad(cv2.boxPoints(rect)) * step
        ordered[:, 0] = np.clip(ordered[:, 0], 0, image.width - 1)
        ordered[:, 1] = np.clip(ordered[:, 1], 0, image.height - 1)
        x0, y0 = np.floor(ordered.min(axis=0)).astype(int)
        x1, y1 = np.ceil(ordered.max(axis=0)).astype(int)
        candidates.append({
            "box": [int(x0), int(y0), int(x1 - x0), int(y1 - y0)],
            "quad": [[round(float(x), 1), round(float(y), 1)]
                     for x, y in ordered],
            "score": round((4.36 if art_anchor and not full_face else 4.28)
                           + 0.12 * min(fill, 1.0), 3),
            "source": ("chroma-art" if art_anchor and not full_face
                       else "chroma"),
            "anchor": ("art-region" if art_anchor and not full_face
                       else "saturated-face"),
            "rotation": round(float(angle), 1),
        })
    return candidates


def _closed_face_scene_candidates(image, gray_full):
    """Prefer complete rectangular faces over guesses from interior features.

    Closing small breaks in the bounded detector plane reconnects titles,
    artwork and rules panels. Several contrast levels handle exposure changes;
    aspect and rectangularity gates reject partial panels and merged hands.
    Coordinates and sizes remain relative to the image, not a particular card.
    """
    step = max(1, int(np.ceil(max(image.size) / _DETECT_MAX_DIM)))
    gray = gray_full[::step, ::step]
    low, high = np.percentile(gray, (2, 98))
    if high - low < 20:
        return []
    lut = np.clip((np.arange(256, dtype=np.float32) - low)
                  * (255.0 / (high - low)), 0, 255).astype(np.uint8)
    normalized = lut[gray]
    options = []
    kernel = np.ones((5, 5), np.uint8)
    for threshold in (100, 125, 150):
        mask = cv2.morphologyEx((normalized > threshold).astype(np.uint8),
                                cv2.MORPH_CLOSE, kernel)
        contours, _ = cv2.findContours(mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            rect = cv2.minAreaRect(contour)
            width, height = rect[1]
            if min(width, height) < 35:
                continue
            area = width * height
            aspect = min(width, height) / max(width, height)
            fill = cv2.contourArea(contour) / area
            if not (0.66 <= aspect <= 0.80 and fill >= 0.86
                    and 0.012 <= area / gray.size <= 0.15):
                continue
            quad = _expand_card_quad(cv2.boxPoints(rect)) * step
            if (quad[:, 0].min() < 0 or quad[:, 1].min() < 0
                    or quad[:, 0].max() >= image.width
                    or quad[:, 1].max() >= image.height):
                continue
            x0, y0 = np.floor(quad.min(axis=0)).astype(int)
            x1, y1 = np.ceil(quad.max(axis=0)).astype(int)
            options.append({
                "box": [int(x0), int(y0), int(x1-x0), int(y1-y0)],
                "quad": quad.round(1).tolist(),
                "score": round(4.5 + 0.1 * fill, 3),
                "source": "closed-face", "anchor": "complete-face",
            })
    return options


def _border_scene_candidates(image, gray_full, image_array):
    """Find small cards on mixed surfaces from enclosing border evidence.

    A bright-face mask merges into light wood, while a broad red mask merges
    red cards into brown wood. Sweep dark-border levels instead; enclosed
    contours remain card-shaped on either surface. Unclosed edges recover
    reflective faces, and a narrow saturated hue mask isolates full-art red
    cards from the surrounding brown background. No card names or positions
    participate in detection.
    """
    step = max(1, int(np.ceil(max(image.size) / _DETECT_MAX_DIM)))
    gray = gray_full[::step, ::step]
    candidates = []

    def collect(mask, source, minimum_fill=0.88):
        contours, _ = cv2.findContours(mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            rect = cv2.minAreaRect(contour)
            width, height = rect[1]
            if min(width, height) < 30:
                continue
            area = cv2.contourArea(contour)
            aspect = min(width, height) / max(width, height)
            fill = area / (width * height)
            if not (0.62 <= aspect <= 0.82 and fill >= minimum_fill
                    and 0.003 <= area / gray.size <= 0.25):
                continue
            quad = _expand_card_quad(cv2.boxPoints(rect)) * step
            if (quad[:, 0].min() < 0 or quad[:, 1].min() < 0
                    or quad[:, 0].max() >= image.width
                    or quad[:, 1].max() >= image.height):
                continue
            x0, y0 = np.floor(quad.min(axis=0)).astype(int)
            x1, y1 = np.ceil(quad.max(axis=0)).astype(int)
            candidates.append({
                "box": [int(x0), int(y0), int(x1-x0), int(y1-y0)],
                # Supplement weak interior guesses without displacing an
                # already complete, high-rectangularity bright-face detection.
                "quad": quad.round(1).tolist(), "score": 4.45,
                "source": source, "anchor": "enclosing-border",
            })

    kernel = np.ones((3, 3), np.uint8)
    for threshold in (25, 50, 75, 100, 125):
        mask = cv2.morphologyEx((gray < threshold).astype(np.uint8),
                                cv2.MORPH_CLOSE, kernel)
        collect(mask, "border")
    collect(cv2.Canny(cv2.GaussianBlur(gray, (3, 3), 0), 50, 150), "edge-open")
    hsv = cv2.cvtColor(image_array[::step, ::step], cv2.COLOR_RGB2HSV)
    mask = (((hsv[:, :, 0] < 10) | (hsv[:, :, 0] > 170))
            & (hsv[:, :, 1] > 100) & (hsv[:, :, 2] > 30)).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    collect(mask, "saturated-hue", minimum_fill=0.55)
    return candidates


def _edge_scene_candidates(image, gray_full=None):
    """Recover conventional card boundaries independent of interior color."""
    step = max(1, int(np.ceil(max(image.size) / _DETECT_MAX_DIM)))
    gray = (gray_of(image) if gray_full is None else gray_full)[::step, ::step]
    low, high = np.percentile(gray, (2, 98))
    if high - low < 20:
        return []
    lut = np.clip((np.arange(256, dtype=np.float32) - low)
                  * (255.0 / (high - low)), 0, 255).astype(np.uint8)
    normalized = lut[gray]
    blurred = cv2.GaussianBlur(normalized, (5, 5), 0)
    edges = cv2.Canny(blurred, 12, 36)
    edges = cv2.morphologyEx(
        edges, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    contours, _ = cv2.findContours(
        edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    frame_area = edges.shape[0] * edges.shape[1]
    candidates = []
    for contour in contours:
        area = float(cv2.contourArea(contour))
        rect = cv2.minAreaRect(contour)
        (_cx, _cy), (rw, rh), angle = rect
        if min(rw, rh) <= 0:
            continue
        short, long = sorted((rw, rh))
        rect_area = rw * rh
        fill = area / rect_area
        if (not (0.62 <= short / long <= 0.90)
                or not (0.025 * frame_area <= rect_area <= 0.10 * frame_area)
                or fill < 0.55):
            continue
        ordered = _expand_card_quad(cv2.boxPoints(rect)) * step
        ordered[:, 0] = np.clip(ordered[:, 0], 0, image.width - 1)
        ordered[:, 1] = np.clip(ordered[:, 1], 0, image.height - 1)
        x0, y0 = np.floor(ordered.min(axis=0)).astype(int)
        x1, y1 = np.ceil(ordered.max(axis=0)).astype(int)
        candidates.append({
            "box": [int(x0), int(y0), int(x1 - x0), int(y1 - y0)],
            "quad": [[round(float(x), 1), round(float(y), 1)]
                     for x, y in ordered],
            "score": round(4.30 + 0.08 * min(fill, 1.0), 3),
            "source": "edge", "anchor": "outer-boundary",
            "rotation": round(float(angle), 1),
        })
    return candidates


def _box_touches_edge(box, frame):
    x, y, w, h = box
    fw, fh = frame
    ex, ey = max(2, int(0.01 * fw)), max(2, int(0.01 * fh))
    return x <= ex or y <= ey or x + w >= fw - ex or y + h >= fh - ey


def _drop_art_windows(candidates):
    """Drop landscape boxes that sit inside a larger portrait card box.

    A card's artwork window is itself a closed, card-aspect rectangle, just
    turned sideways. On a bright face the closed-face detector can score it
    above the real card border, and the merge then discards the real card
    as its "duplicate". Title OCR on the art finds nothing, and the frontend
    shows a misleading hint. A sideways card never sits wholly inside a
    much larger upright card, so the orientation mismatch is a safe tell.
    """
    kept = []
    for candidate in candidates:
        bx, by, bw, bh = candidate["box"]
        inside_portrait = False
        if bw > bh:
            for other in candidates:
                ox, oy, ow, oh = other["box"]
                if oh <= ow or ow * oh < 1.8 * bw * bh:
                    continue
                ix = max(0, min(bx + bw, ox + ow) - max(bx, ox))
                iy = max(0, min(by + bh, oy + oh) - max(by, oy))
                if ix * iy >= 0.9 * bw * bh:
                    inside_portrait = True
                    break
        if not inside_portrait:
            kept.append(candidate)
    return kept


def _merge_scene_candidates(candidates, limit=8, frame=None):
    candidates = _drop_art_windows(candidates)
    candidates = sorted(
        candidates,
        key=lambda item: (item["score"], item["box"][2] * item["box"][3]),
        reverse=True)
    selected = []
    for candidate in candidates:
        bx, by, bw, bh = candidate["box"]
        duplicate = False
        for existing in selected:
            ex, ey, ew, eh = existing["box"]
            ix0, iy0 = max(bx, ex), max(by, ey)
            ix1, iy1 = min(bx + bw, ex + ew), min(by + bh, ey + eh)
            intersection = max(0, ix1 - ix0) * max(0, iy1 - iy0)
            union = bw * bh + ew * eh - intersection
            smaller = min(bw * bh, ew * eh)
            similar_size = (0.70 <= bw / max(ew, 1) <= 1.30
                            and 0.70 <= bh / max(eh, 1) <= 1.30)
            vertically_shifted_twin = (
                similar_size
                and abs((bx + bw / 2) - (ex + ew / 2))
                    <= 0.20 * max(bw, ew)
                and smaller and intersection / smaller >= 0.35)
            if ((union and intersection / union >= 0.45)
                    or (smaller and intersection / smaller >= 0.75)
                    or vertically_shifted_twin):
                duplicate = True
                # Deck boxes and sleeves give a second, slightly larger
                # border that reaches the frame edge. Keep the nested twin
                # that fits inside the frame instead of flagging the card
                # as clipped.
                if (frame and _box_touches_edge(existing["box"], frame)
                        and not _box_touches_edge(candidate["box"], frame)
                        and bw * bh >= 0.75 * ew * eh
                        and candidate["score"] >= existing["score"] - 0.2):
                    selected[selected.index(existing)] = candidate
                break
        if not duplicate:
            selected.append(candidate)
            if len(selected) >= limit:
                break
    selected.sort(key=lambda item: (item["box"][0], item["box"][1]))
    return selected


def _card_candidates_from_hole(x0, y0, w, h):
    """Infer card boxes from a bright interior component.

    Each result includes the interior feature used as its anchor. Keeping
    that provenance lets the detector reject a holder pocket pretending to
    be a name banner without weakening text-box detection on dark cards.
    """
    cands = []
    ar = w / h
    if 0.68 <= ar <= 0.88:
        # At long camera distances the card's small gaps and fine border blur
        # together, so most of its bright face can become one portrait-shaped
        # component. Treat that component as an inset card face as well as the
        # text-box hypothesis below. Exact-printing validation remains the
        # identity gate, so this cannot publish a result from shape alone.
        card_w = w / 0.96
        card_h = card_w / CARD_AR
        cands.append((x0 - 0.02 * card_w, y0 - 0.04 * card_h,
                      card_w, card_h, "face"))
    if ar > 2.2:
        card_w = w / 0.90
        card_h = card_w / CARD_AR
        cands.append((x0 - 0.05 * card_w, y0 - 0.055 * card_h,
                      card_w, card_h, "banner"))
        # A type-line band begins roughly 58–60% down a normal MTG card.
        # The old 18.5% offset cropped only the lower half of a live card and
        # made title OCR impossible when the dark silhouette merged into the
        # surrounding scene.
        cands.append((x0 - 0.05 * card_w, y0 - 0.60 * card_h,
                      card_w, card_h, "type"))
    elif ar > 1.25:
        card_w = w / 0.86
        card_h = card_w / CARD_AR
        cands.append((x0 - 0.07 * card_w, y0 - 0.14 * card_h,
                      card_w, card_h, "art"))
    else:
        card_w = w / 0.92
        card_h = card_w / CARD_AR
        cands.append((x0 - 0.04 * card_w, y0 - 0.17 * card_h,
                      card_w, card_h, "text"))
    return cands

def _card_likeness(g, x0, y0, w, h, require_vertical_structure=True):
    """Continuous card-face score; zero means the candidate fails a gate.

    Interior-derived hypotheses normally require the lower rules area to be
    brighter than the artwork. A near-card-aspect face component already has
    stronger geometric provenance, and modern bright artwork can invert that
    vertical relationship, so callers may omit only that one gate.
    """
    x0, y0, w, h = map(int, (x0, y0, w, h))
    z = g[y0:y0 + h, x0:x0 + w]
    if z.size < 400 or w <= 0 or h <= 0:
        return 0.0
    bright = float((z > 180).mean())
    dark = float((z < 100).mean())
    p10, p90 = np.percentile(z, (10, 90))
    local_contrast = float(p90 - p10)
    t3 = max(1, h // 3)
    structure = float(z[2 * t3:, :].mean() - z[:t3, :].mean())
    # Exposure is not geometry. A repositioned camera can make nominally
    # white rules text darker than the old absolute >180 threshold while the
    # same card still has strong local contrast. Retain only an upper bright
    # bound and validate dynamic range, dark border, vertical structure, and
    # aspect independently of absolute illumination.
    if (bright > 0.82 or dark < 0.05 or local_contrast < 35
            or (require_vertical_structure and structure < 10)):
        return 0.0
    aspect = max(0.0, 1.0 - abs(w / h - CARD_AR) / 0.30)
    structure_score = (0.25 * min(structure / 80.0, 1.0)
                       if require_vertical_structure else 0.0)
    return (3.0 + 0.20 * min(local_contrast / 100.0, 1.0)
            + 0.20 * min(dark / 0.45, 1.0)
            + structure_score + 0.25 * aspect)

def detect_card_bbox(gray_full, with_score=False, all_candidates=False):
    """Find one or more upright MTG cards in an arbitrary-resolution frame.

    All size and edge gates are relative to the input frame. The analysis
    plane is capped at 960 px on its long edge, so a 720p phone image and a
    4K USB frame follow the same algorithm and have bounded runtime.

    Candidates come from dark silhouettes and bright card-face interiors.
    A valid dark silhouette receives a small reliability bonus. In
    particular, area alone can no longer make a large white holder pocket
    beat the actual card. A banner-derived candidate must also have evidence
    of a dark card edge immediately above it.
    """
    if gray_full.ndim != 2 or min(gray_full.shape) < 80:
        if all_candidates:
            return []
        return (None, 0.0) if with_score else None
    step = max(1, int(np.ceil(max(gray_full.shape) / _DETECT_MAX_DIM)))
    g = gray_full[::step, ::step]
    H, W = g.shape
    frame_area = H * W
    cands = []  # x, y, w, h, source, anchor

    # Normalize illumination on the bounded analysis plane. Candidate
    # segmentation must depend on scene contrast, not one camera's exposure,
    # distance, or white balance. Likeness is still measured from original
    # pixels below, using local contrast inside each hypothesis.
    low, high = np.percentile(g, (2, 98))
    if high - low < 20:
        if all_candidates:
            return []
        return (None, 0.0) if with_score else None
    # Grayscale has only 256 possible inputs. A lookup table produces the
    # same percentile normalization without allocating a full float32 frame.
    normalization_lut = np.clip(
        (np.arange(256, dtype=np.float32) - low)
        * (255.0 / (high - low)), 0, 255).astype(np.uint8)
    segmentation = normalization_lut[g]

    dark = segmentation < 105
    min_component = max(180, 0.0005 * frame_area)
    for x0, y0, w, h, size in _connected_component_stats(dark):
        if size < min_component:
            continue
        x1, y1 = x0 + w, y0 + h
        if (w < max(35, 0.07 * W) or h < max(50, 0.10 * H)
                or w > 0.90 * W or h > 0.95 * H):
            continue
        if not (0.48 <= w / h <= 0.98):
            continue
        # Split Saga columns break up an otherwise valid dark silhouette;
        # 0.34 retains that outer frame while aspect/likeness validation
        # still rejects sparse scene components.
        if size / (w * h) < 0.34:
            continue
        if (x0 < 0.008 * W or x1 > 0.992 * W
                or y0 < 0.008 * H or y1 > 0.998 * H):
            continue
        cands.append((x0, y0, w, h, "dark", "silhouette"))

    bright = segmentation > _HOLE_BRIGHT
    for x0, y0, w, h, size in _connected_component_stats(bright):
        x1, y1 = x0 + w, y0 + h
        if w < max(8, 0.012 * W) or h < max(6, 0.008 * H):
            continue
        if y0 == 0 or x0 == 0 or y1 == H or x1 == W:
            continue
        if size / (w * h) < 0.30:
            continue
        for cx0, cy0, cw, ch, anchor in _card_candidates_from_hole(
                x0, y0, w, h):
            if (cx0 < 2 or cy0 < 2 or cx0 + cw > W - 2
                    or cy0 + ch > H - 2):
                continue
            if (cw < max(35, 0.07 * W) or ch < max(50, 0.10 * H)
                    or cw > 0.95 * W or ch > 0.98 * H
                    or cw * ch < 0.006 * frame_area):
                continue
            if anchor == "banner":
                # A real name banner has the card's outer edge above it.
                # The white holder pocket that caused the regression has
                # no dark pixels in this exact predicted edge band.
                top = segmentation[
                    int(cy0 + 0.010 * ch):max(
                        int(cy0 + 0.010 * ch) + 1,
                        int(cy0 + 0.052 * ch)),
                    int(cx0 + 0.08 * cw):int(cx0 + 0.92 * cw)]
                if (top.size and float((top < 110).mean()) < 0.08
                        and float(top.mean()) > 125):
                    continue
            cands.append((cx0, cy0, cw, ch, "hole", anchor))

    # A tightly framed phone photo can contain no enclosed exterior contour.
    # Treat the full frame as a last-resort candidate only when its portrait
    # aspect is already card-like; detected interior/silhouette candidates
    # still outrank it.
    if 0.58 <= W / H <= 0.85:
        cands.append((0, 0, W, H, "frame", "full"))

    ranked = []
    for cand in cands:
        face_component = cand[5] == "face"
        likeness = _card_likeness(
            g, *cand[:4], require_vertical_structure=not face_component)
        if likeness < 3.0:
            continue
        reliability = (0.55 if face_component else
                       0.38 if cand[4] == "dark" else 0.0)
        key = (likeness + reliability, cand[2] * cand[3])
        x0, y0, w, h = cand[:4]
        x = max(0, int(round(x0 * step)))
        y = max(0, int(round(y0 * step)))
        x1 = min(gray_full.shape[1], int(round((x0 + w) * step)))
        y1 = min(gray_full.shape[0], int(round((y0 + h) * step)))
        ranked.append((key, cand, (x, y, x1 - x, y1 - y)))

    ranked.sort(key=lambda item: item[0], reverse=True)

    if all_candidates:
        # One physical card can generate face, text, and banner hypotheses.
        # Add strongly rectangular arbitrary-angle faces, then retain the
        # strongest of heavily overlapping alternatives.
        scene_options = [
            {"box": list(box), "score": round(float(key[0]), 3),
             "source": cand[4], "anchor": cand[5]}
            for key, cand, box in ranked if key[0] >= 3.88
        ]
        scene_options.extend(_rotated_scene_candidates(
            segmentation, step, gray_full.shape[1], gray_full.shape[0]))
        scene_options.sort(
            key=lambda item: (item["score"],
                              item["box"][2] * item["box"][3]),
            reverse=True)
        selected = []
        for option in scene_options:
            bx, by, bw, bh = option["box"]
            duplicate = False
            for existing in selected:
                ex, ey, ew, eh = existing["box"]
                ix0, iy0 = max(bx, ex), max(by, ey)
                ix1, iy1 = min(bx + bw, ex + ew), min(by + bh, ey + eh)
                intersection = max(0, ix1 - ix0) * max(0, iy1 - iy0)
                union = bw * bh + ew * eh - intersection
                smaller = min(bw * bh, ew * eh)
                if (union and intersection / union >= 0.45) \
                        or (smaller and intersection / smaller >= 0.75):
                    duplicate = True
                    break
            if duplicate:
                continue
            selected.append(option)
            if len(selected) >= 8:
                break
        selected.sort(key=lambda item: (item["box"][0], item["box"][1]))
        return selected

    if not ranked:
        return (None, 0.0) if with_score else None
    best_key, _best, box = ranked[0]
    return (box, best_key[0]) if with_score else box

def box_sharpness(gray_full, box):
    """Laplacian variance inside the card box (full-res). Higher = in focus."""
    x, y, w, h = box
    z = gray_full[y:y + h, x:x + w]
    if z.shape[0] < 4 or z.shape[1] < 4:
        return 0.0
    # Cast only the card crop, not the entire 4K frame, so Laplacian
    # subtraction cannot wrap in uint8.
    z = np.asarray(z, dtype=np.float32)
    c = z[1:-1, 1:-1]
    lap = c * 4 - (z[:-2, 1:-1] + z[2:, 1:-1] + z[1:-1, :-2] + z[1:-1, 2:])
    return float((lap * lap).mean())

def estimate_card_skew(gray_full, box):
    """Estimate small card rotation from its top dark edge, in degrees."""
    x, y, w, h = box
    z = gray_full[y:y + max(8, int(0.20 * h)), x:x + w]
    xs, ys = [], []
    stride = max(2, w // 180)
    for column in range(int(0.08 * w), int(0.92 * w), stride):
        hits = np.flatnonzero(z[:, column] < 80)
        if hits.size:
            xs.append(column)
            ys.append(int(hits[0]))
    if len(xs) < 20:
        return 0.0
    xs = np.asarray(xs, dtype=np.float32)
    ys = np.asarray(ys, dtype=np.float32)
    low, high = np.percentile(ys, (15, 85))
    keep = (ys >= low) & (ys <= high)
    if int(keep.sum()) < 12:
        return 0.0
    slope = float(np.polyfit(xs[keep], ys[keep], 1)[0])
    angle = float(np.degrees(np.arctan(slope)))

    # For visibly rotated cards, verify the angle from the outer dark card
    # silhouette. The old ±4° clamp made an 11° live Syr Gwyn unreadable even
    # though its title was sharp. minAreaRect is reliable here only when the
    # component fills a card-shaped, highly rectangular region.
    if cv2 is not None and abs(angle) >= 3.0:
        full = gray_full[y:y + h, x:x + w]
        mask = (full < 120).astype(np.uint8) * 255
        kernel_size = max(5, min(13, round(min(w, h) / 120)))
        kernel = cv2.getStructuringElement(
            cv2.MORPH_RECT, (kernel_size, kernel_size))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=2)
        contours, _ = cv2.findContours(
            mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for contour in sorted(contours, key=cv2.contourArea, reverse=True):
            area = float(cv2.contourArea(contour))
            if area < 0.20 * w * h:
                break
            (_cx, _cy), (rw, rh), rect_angle = cv2.minAreaRect(contour)
            if min(rw, rh) <= 0:
                continue
            rectangularity = area / (rw * rh)
            aspect = min(rw, rh) / max(rw, rh)
            if rectangularity < 0.75 or not (0.58 <= aspect <= 0.82):
                continue
            long_angle = rect_angle if rw >= rh else rect_angle + 90.0
            correction = (90.0 + long_angle if long_angle < 0
                          else long_angle - 90.0)
            if abs(correction) <= 15.0:
                return float(correction)

    # The title-strip OCR handles small rotation well; limit unverified large
    # artwork-derived estimates rather than rotating toward a false edge.
    return max(-4.0, min(4.0, angle))


def rectify_rotated_card(crop, skew):
    """Perspective-warp a clearly rotated dark-bordered card upright.

    Cropping a slanted title band before rotating it discards letters at the
    two ends—the exact failure seen with the live stacked Mole Man card. This
    uses the already-validated dark rectangular component to extract the full
    card first, then OCR can use normal fixed title coordinates.
    """
    if cv2 is None or abs(skew) < 4.0:
        return crop, False
    rgb = np.asarray(crop.convert("RGB"))
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    mask = (gray < 120).astype(np.uint8) * 255
    h, w = gray.shape
    kernel_size = max(5, min(13, round(min(w, h) / 120)))
    kernel = cv2.getStructuringElement(
        cv2.MORPH_RECT, (kernel_size, kernel_size))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=2)
    contours, _ = cv2.findContours(
        mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    rect = None
    for contour in sorted(contours, key=cv2.contourArea, reverse=True):
        area = float(cv2.contourArea(contour))
        if area < 0.20 * w * h:
            break
        candidate = cv2.minAreaRect(contour)
        (_cx, _cy), (rw, rh), _angle = candidate
        if min(rw, rh) <= 0:
            continue
        rectangularity = area / (rw * rh)
        aspect = min(rw, rh) / max(rw, rh)
        if rectangularity >= 0.75 and 0.58 <= aspect <= 0.82:
            rect = candidate
            break
    if rect is None:
        return crop, False

    points = cv2.boxPoints(rect).astype(np.float32)
    sums = points.sum(axis=1)
    diffs = np.diff(points, axis=1).ravel()
    ordered = np.array([
        points[np.argmin(sums)], points[np.argmin(diffs)],
        points[np.argmax(sums)], points[np.argmax(diffs)],
    ], dtype=np.float32)
    top_left, top_right, bottom_right, bottom_left = ordered
    out_w = round(max(np.linalg.norm(bottom_right - bottom_left),
                      np.linalg.norm(top_right - top_left)))
    out_h = round(max(np.linalg.norm(top_right - bottom_right),
                      np.linalg.norm(top_left - bottom_left)))
    if out_w > out_h:
        ordered = np.array(
            [bottom_left, top_left, top_right, bottom_right],
            dtype=np.float32)
        out_w, out_h = out_h, out_w
    if out_w < 100 or out_h < 140:
        return crop, False

    destination = np.array([
        [0, 0], [out_w - 1, 0],
        [out_w - 1, out_h - 1], [0, out_h - 1],
    ], dtype=np.float32)
    transform = cv2.getPerspectiveTransform(ordered, destination)
    warped = cv2.warpPerspective(
        rgb, transform, (out_w, out_h), flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT, borderValue=(255, 255, 255))
    return Image.fromarray(warped), True

# ------------------------------------------------------------ camera ring
class Camera:
    """Owns the ffmpeg MJPEG pipe.

    Two threads keep the preview at the camera's native rate:
      * _reader  - drains the pipe and appends raw frames to the ring. It
                   never decodes or analyzes, so it cannot fall behind the
                   camera and the preview never accumulates latency.
      * _scorer  - periodically decodes the newest frame for card
                   detection, box sharpness and a transient visual fingerprint.
                   If it falls behind it simply scores a newer frame, so it
                   can never build a backlog either.
    Ring entries are [ts, jpeg, sharp] lists; the scorer backfills sharp
    (0.0 until scored). If ffmpeg dies (USB yank, crash) the reader
    respawns it, so a re-plugged camera recovers without a server restart."""

    SCORE_PERIOD = 0.12     # newest-frame scoring (~8 Hz on this machine)
    RESTART_DELAY = 2.0     # seconds to wait before respawning ffmpeg

    def __init__(self, ffmpeg, device="Document Camera"):
        self.ffmpeg = ffmpeg
        self.device = device
        self.proc = None
        self.ring = deque(maxlen=RING_SIZE)
        self.lock = threading.Lock()
        self.status = {"present": False, "box": None, "sharp": 0.0,
                       "peak": 0.0, "fp": None}
        self.alive = False
        self.fps = 0.0
        self._fps_samples = deque(maxlen=200)
        self.score_history = deque(maxlen=16)
        self.scored_jpeg = None
        self.scan_busy = threading.Event()
        self.restarts = 0
        self._stop = threading.Event()
        self._thread = None
        self._scorer_thread = None
        self._connect()

    def _spawn(self, start_reader=True):
        cmd = [self.ffmpeg, "-hide_banner", "-loglevel", "error",
               "-f", "dshow", "-i", f"video={self.device}",
               "-c:v", "copy", "-f", "mjpeg", "pipe:1"]
        self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL)
        self.alive = True
        if start_reader:
            self._thread = threading.Thread(target=self._reader, daemon=True)
            self._thread.start()
        log("camera stream started")

    def _connect(self):
        self._spawn()
        self._scorer_thread = threading.Thread(target=self._scorer, daemon=True)
        self._scorer_thread.start()

    def _reader(self):
        """Drain the ffmpeg pipe as fast as it comes - no image work here.
        That is what keeps the preview at the camera's native frame rate
        instead of accumulating latency when processing is busy."""
        buf = b""
        while not self._stop.is_set():
            if self.proc.poll() is not None:
                # ffmpeg exited (USB yank, crash, ...): reset and respawn.
                log(f"camera stream ended (ffmpeg exit {self.proc.poll()}); "
                    f"respawning in {self.RESTART_DELAY:.0f}s")
                with self.lock:
                    self.ring.clear()
                    self.score_history.clear()
                    self.scored_jpeg = None
                    self.status = {"present": False, "box": None,
                                   "sharp": 0.0, "peak": 0.0, "fp": None}
                self.fps = 0.0
                time.sleep(self.RESTART_DELAY)
                if self._stop.is_set():
                    return
                self.restarts += 1
                # This reader continues on the replacement pipe. Starting a
                # second reader here would make both threads consume the same
                # stdout and corrupt/drop MJPEG frames after a reconnect.
                self._spawn(start_reader=False)
                buf = b""
                self._fps_samples.clear()
                continue
            chunk = self.proc.stdout.read(1 << 20)
            if not chunk:
                continue  # pipe closed; the loop top respawns ffmpeg
            buf += chunk
            while True:
                i = buf.find(b"\xff\xd8")
                if i < 0:
                    if len(buf) > 8 * 1024 * 1024:
                        buf = buf[-(1 << 20):]
                    break
                j = buf.find(b"\xff\xd9", i + 2)
                if j < 0:
                    if len(buf) > 8 * 1024 * 1024:
                        buf = buf[len(buf) // 2:]
                    break
                jpeg = buf[i:j + 2]
                buf = buf[j + 2:]
                if len(jpeg) < 5000:
                    continue
                ts = time.time()
                # fps = frames drained per wall-clock second over a rolling
                # 3 s window. Arrival timestamps cluster when a whole chunk
                # of frames arrives in one pipe read, so span-based rates
                # blew up to absurd values; counting against fixed wall-clock
                # time reports the true preview drain rate.
                self._fps_samples.append(ts)
                cutoff = ts - 3.0
                while self._fps_samples and self._fps_samples[0] < cutoff:
                    self._fps_samples.popleft()
                self.fps = len(self._fps_samples) / 3.0
                with self.lock:
                    self.ring.append([ts, jpeg, 0.0])

    def _scorer(self):
        """Score the newest frame on a ~6-8 Hz cadence: card detection, box
        sharpness and the auto-scan fingerprint. Runs off the drain path,
        so a slow decode can never stall the preview; if it falls behind it
        simply scores the newest frame instead of building a backlog."""
        time.sleep(0.05)  # reader/scorer naturally wait if no frame exists yet
        last_scored = None
        while not self._stop.is_set():
            if self.scan_busy.is_set():
                time.sleep(0.02)
                continue
            with self.lock:
                entry = self.ring[-1] if self.ring else None
            if entry is None or entry[1] is last_scored:
                time.sleep(0.1)
                continue
            last_scored = entry[1]
            t0 = time.time()
            box, sharp, fp = None, 0.0, None
            try:
                im = Image.open(io.BytesIO(entry[1])).convert("RGB")
                gray = gray_of(im)
                box = detect_card_bbox(gray)
                if box:
                    x, y, w, h = box
                    sharp = box_sharpness(gray, box)
                    fp = card_fingerprint(im.crop((x, y, x + w, y + h)))
            except Exception:
                box, sharp, fp = None, 0.0, None
            with self.lock:
                entry[2] = sharp
                window = [f[2] for f in self.ring if f[2] > 0][-15:]
                self.scored_jpeg = entry[1] if box is not None else None
                self.status = {
                    "present": box is not None,
                    "box": box,
                    "sharp": sharp,
                    "peak": max(window) if window else 0.0,
                    "fp": fp,
                }
                self.score_history.append((time.time(), box, sharp, fp))
            time.sleep(max(0.0, self.SCORE_PERIOD - (time.time() - t0)))

    def recent(self, seconds=1.2):
        """Scored frames from the ring within the last `seconds`."""
        now = time.time()
        with self.lock:
            frames = [f for f in self.ring if now - f[0] <= seconds]
            return list(frames)

    def recent_scores(self, seconds=1.5):
        now = time.time()
        with self.lock:
            return [x for x in self.score_history if now - x[0] <= seconds]

    def latest_jpeg(self, scored=False):
        with self.lock:
            if scored:
                return self.scored_jpeg
            if not self.ring:
                return None
            return self.ring[-1][1]

    def latest_scored_snapshot(self):
        """Atomically return the scored JPEG and its already-computed box."""
        with self.lock:
            return (self.scored_jpeg, self.status.get("box"),
                    self.status.get("sharp"))

    def close(self):
        self._stop.set()
        self.alive = False
        try:
            self.proc.kill()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=3)
        except Exception:
            pass


# ------------------------------------------------------------ card tools
def enhance(im):
    im = ImageEnhance.Brightness(im).enhance(1.15)
    im = ImageEnhance.Contrast(im).enhance(1.30)
    return im.filter(ImageFilter.UnsharpMask(radius=2, percent=110))

def name_strip(crop, w, h):
    """The primary name-banner window, tuned empirically on real frames:
    y 5-15% covers the banner top ornament through full name descenders
    (name text sits at ~9-13.5% of card height); x stops at 78%, before the
    right-aligned mana cost, which tesseract transcribes as garbage.
    """
    return crop.crop((int(w * 0.04), int(h * 0.05),
                      int(w * 0.78), int(h * 0.15)))

# Name-strip variants:
# (x0, x1, y0, y1, scale, channel, psm, trim_top, deskew, preprocess).
# No single geometry+scale wins on every frame, so OCR runs a fast pair first
# and lets Oracle scoring decide whether the fallback group is needed. The 2-10.5% strips hug the banner
# itself (the card box top is the outer border, so the name sits at
# ~4-9% of the box height); the 5-15% strips cover boxes whose top edge
# falls below the banner. channel: None = luminance, 0 = red channel
# (separates dark name ink from a gold/cream banner far better than
# luminance when the frame is shadowed); psm 8 = single line, more
# robust on noisy banners.
_OCR_VARIANTS = (
    # Fast stage: complementary red-channel and luminance reads.
    (0.06, 0.75, 0.055, 0.135, 4, 0, "8", False, False, "otsu"),
    (0.06, 0.75, 0.055, 0.135, 4, None, "8", False, True, "otsu"),
    # A tilted silver title bar survives better without hard binarization.
    (0.035, 0.80, 0.05, 0.14, 4, 0, "7", False, "soft", "sharp"),
    # Difficult-card fallbacks, launched only when the fast stage is weak.
    (0.06, 0.75, 0.055, 0.135, 4, 0, "7", False, True, "otsu"),
    (0.05, 0.78, 0.05, 0.14, 4, 0, "8", False, False, "otsu"),
    (0.04, 0.78, 0.05, 0.15, 4, None, "7", False, True, "otsu"),
    (0.04, 0.78, 0.055, 0.145, 4, None, "7", False, False, "otsu"),
)
_OCR_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',- "

def _ocr_one(strip, scale, channel=None, psm="7", trim_top=False,
             preprocess="otsu"):
    if trim_top:
        # drop the banner's ornamental top edge; the name text sits below
        # it and the wavy rule confuses the line detector
        strip = strip.crop((0, int(strip.height * 0.35), strip.width, strip.height))
    if channel is None:
        g = ImageOps.grayscale(strip)
    else:
        arr = np.asarray(strip.convert("RGB"), dtype=np.uint8)
        g = Image.fromarray(arr[:, :, channel])
    g = g.resize((strip.width * scale, strip.height * scale), LANCZOS)
    g = ImageOps.autocontrast(g)
    if preprocess == "sharp":
        # Silver/blue title bars can lose letter strokes under a global hard
        # threshold. Preserve their grayscale and strengthen only local edges.
        g = g.filter(ImageFilter.UnsharpMask(radius=1, percent=180, threshold=2))
    else:
        # Otsu binarize with polarity correction (black ink on white): the
        # biggest OCR quality win on shadowed gold/cream banners.
        a = np.asarray(g, dtype=np.float32)
        hist, _ = np.histogram(a, bins=256, range=(0, 256))
        total = a.size
        sum_all = float(np.dot(np.arange(256), hist))
        best_v, bt, w_bg, sum_bg = 0.0, 128, 0, 0.0
        for t in range(256):
            w_bg += hist[t]
            if w_bg == 0:
                continue
            w_fg = total - w_bg
            if w_fg == 0:
                break
            sum_bg += t * hist[t]
            m_bg = sum_bg / w_bg
            m_fg = (sum_all - sum_bg) / w_fg
            var = w_bg * w_fg * (m_bg - m_fg) ** 2
            if var > best_v:
                best_v, bt = var, t
        mask = a > bt
        if mask.mean() > 0.5:
            mask = ~mask
        g = Image.fromarray(np.where(mask, 0, 255).astype(np.uint8))
    buf = io.BytesIO()
    g.save(buf, format="PNG")
    buf.seek(0)
    # Card names are letters plus ' , - and spaces; a whitelist stops
    # tesseract from transcribing banner ornaments and art bleed-through.
    try:
        r = subprocess.run([TESS, "-", "-", "--psm", psm,
                            "-c", f"tessedit_char_whitelist={_OCR_WHITELIST}"],
                           input=buf.getvalue(), capture_output=True, timeout=30)
    except subprocess.TimeoutExpired:
        return None
    return " ".join(r.stdout.decode("utf-8", "replace").split()) or None

def _ocr_name_tesseract(crop, skew=0.0):
    """Legacy fallback: read the name with staged Tesseract processes.

    The common path launches two complementary variants and returns as soon
    as their best Oracle match is strong. The other four variants run only
    for difficult frames. This preserves broad card-frame support without
    charging every scan the old six-process latency.
    """
    deskewed = (crop.rotate(skew, expand=False, resample=Image.BICUBIC,
                            fillcolor=(0, 0, 0))
                if abs(skew) >= 0.75 else crop)
    soft_skew = skew * 0.75
    soft_deskewed = (crop.rotate(soft_skew, expand=False,
                                 resample=Image.BICUBIC, fillcolor=(0, 0, 0))
                     if abs(soft_skew) >= 0.75 else crop)

    def run_variant(v):
        x0, x1, y0, y1, scale, channel, psm, trim_top, deskew, prep = v
        source = (soft_deskewed if deskew == "soft"
                  else deskewed if deskew else crop)
        strip = source.crop((int(source.width * x0), int(source.height * y0),
                             int(source.width * x1), int(source.height * y1)))
        return _ocr_one(strip, scale, channel, psm, trim_top, prep)

    def best_of(raws, current=(None, 0.0, None)):
        best_name, best_score, best_raw = current
        for raw in raws:
            if not raw:
                continue
            name, score = find_card_by_ocr(raw)
            if name and score >= NAME_MATCH_MIN and score > best_score:
                best_name, best_score, best_raw = name, score, raw
        return best_name, best_score, best_raw

    fast = _OCR_VARIANTS[:3]
    with ThreadPoolExecutor(max_workers=len(fast)) as pool:
        fast_raws = list(pool.map(run_variant, fast))
    best = best_of(fast_raws, (None, 0.0, fast_raws[0] or fast_raws[1]))
    if best[0] and best[1] >= OCR_FAST_ACCEPT:
        return best

    fallback = _OCR_VARIANTS[3:]
    with ThreadPoolExecutor(max_workers=len(fallback)) as pool:
        fallback_raws = list(pool.map(run_variant, fallback))
    return best_of(fallback_raws, best)


# --------------------------------------------------------- resident fast OCR
_OCR_ENGINE = None
_OCR_ENGINE_LOCK = threading.Lock()
_OCR_INIT_LOCK = threading.Lock()
_OCR_PROFILE = threading.local()
_OCR_BACKEND = "uninitialized"

# Broad and tight title windows. PP-OCRv6 recognition is fast enough to run
# both sequentially; no expensive full-page text detector is needed.
_RAPID_TITLE_VARIANTS = (
    (0.030, 0.860, 0.035, 0.160, 160),
    (0.045, 0.800, 0.045, 0.140, 128),
)
# Stacked or perspective-shifted top cards can begin lower inside the box
# selected from the underlying silhouette. Pay for this read only when both
# normal title windows fail.
_RAPID_TITLE_FALLBACK_VARIANTS = (
    (0.040, 0.820, 0.080, 0.180, 160),
)


def init_ocr():
    """Initialize and warm the recognition-only PP-OCRv6 model once."""
    global _OCR_ENGINE, _OCR_BACKEND
    if _OCR_ENGINE is not None:
        return True
    if RapidOCR is None:
        _OCR_BACKEND = "tesseract-fallback"
        return False
    with _OCR_INIT_LOCK:
        if _OCR_ENGINE is not None:
            return True
        t0 = time.time()
        try:
            _OCR_ENGINE = RapidOCR(params={
                "Global.use_det": False,
                "Global.use_cls": False,
                "Global.use_rec": True,
                "Global.log_level": "ERROR",
                # Oversubscribing cores (the old fixed 8) stalls ONNX on small
                # hosts; match the machine unless CARDSCAN_OCR_THREADS says so.
                "EngineConfig.onnxruntime.intra_op_num_threads": int(
                    os.environ.get("CARDSCAN_OCR_THREADS")
                    or max(1, min(8, os.cpu_count() or 4))),
                "EngineConfig.onnxruntime.inter_op_num_threads": 1,
            })
            # Pay lazy graph/setup costs during startup, never on scan one.
            warm = np.full((64, 512, 3), 255, dtype=np.uint8)
            with _OCR_ENGINE_LOCK:
                _OCR_ENGINE(warm, use_det=False, use_cls=False, use_rec=True)
            if _REFERENCE_ORB is not None:
                orb_warm = np.random.default_rng(0).integers(
                    0, 256, (256, 256), dtype=np.uint8)
                _REFERENCE_ORB.detectAndCompute(orb_warm, None)
            _OCR_BACKEND = "rapidocr-ppocrv6"
            log(f"OCR ready: {_OCR_BACKEND} in {time.time() - t0:.2f}s")
            return True
        except Exception as exc:
            _OCR_ENGINE = None
            _OCR_BACKEND = "tesseract-fallback"
            log(f"RapidOCR unavailable ({exc}); using Tesseract fallback")
            return False


def _rapid_ocr_name(crop, skew=0.0):
    """Recognize fixed title ROIs with resident PP-OCRv6."""
    candidates = []
    stages = []
    variants = _RAPID_TITLE_VARIANTS + _RAPID_TITLE_FALLBACK_VARIANTS
    for variant_index, (x0, x1, y0, y1, target_h) in enumerate(variants):
        stage_started = time.perf_counter()
        strip = crop.crop((int(crop.width * x0), int(crop.height * y0),
                           int(crop.width * x1), int(crop.height * y1)))
        if strip.width < 8 or strip.height < 4:
            continue
        # Rotate only the title strip. Rotating a native 4K card crop cost
        # ~120 ms; this equivalent small-ROI correction costs a few ms.
        if abs(skew) >= 0.75:
            strip = strip.rotate(skew, expand=False, resample=Image.BICUBIC,
                                 fillcolor=(0, 0, 0))
        strip = ImageOps.autocontrast(strip.convert("RGB"))
        target_w = max(64, round(strip.width * target_h / strip.height))
        strip = strip.resize((target_w, target_h), LANCZOS)
        prepared = time.perf_counter()
        with _OCR_ENGINE_LOCK:
            lock_acquired = time.perf_counter()
            result = _OCR_ENGINE(np.asarray(strip), use_det=False,
                                 use_cls=False, use_rec=True)
        inferred = time.perf_counter()
        texts = tuple(getattr(result, "txts", ()) or ())
        confidences = tuple(getattr(result, "scores", ()) or ())
        for i, raw in enumerate(texts):
            if not raw:
                continue
            name, fuzzy = find_card_by_ocr(raw)
            confidence = float(confidences[i]) if i < len(confidences) else 0.0
            if name and confidence >= 0.70:
                candidates.append((fuzzy, confidence, name, raw))
        stages.append({
            "prepare_ms": round((prepared - stage_started) * 1000, 1),
            "lock_ms": round((lock_acquired - prepared) * 1000, 1),
            "infer_ms": round((inferred - lock_acquired) * 1000, 1),
            "match_ms": round((time.perf_counter() - inferred) * 1000, 1),
        })
        # An exact title with strong model confidence cannot be improved by a
        # second geometry read. Typical clear cards save one inference here;
        # fuzzy or lower-confidence reads still get the complementary window.
        perfect = max((candidate for candidate in candidates
                       if candidate[0] >= 0.999
                       and candidate[1] >= 0.90), default=None)
        if perfect is not None:
            _OCR_PROFILE.value = stages
            fuzzy, _confidence, name, raw = perfect
            return name, fuzzy, raw
        if (candidates
                and variant_index + 1 >= len(_RAPID_TITLE_VARIANTS)):
            break
    _OCR_PROFILE.value = stages
    if not candidates:
        return None, 0.0, None
    fuzzy, _confidence, name, raw = max(candidates)
    return name, fuzzy, raw


def _rapid_ocr_scene_top(crop):
    """Read a title touching the top edge of a tightly clipped scene ROI."""
    stages = []
    for x0, x1, y0, y1, target_h in (
            (0.01, 0.95, 0.00, 0.07, 160),
            (0.02, 0.92, 0.00, 0.09, 192)):
        stage_started = time.perf_counter()
        strip = crop.crop((int(crop.width * x0), int(crop.height * y0),
                           int(crop.width * x1), int(crop.height * y1)))
        if strip.width < 8 or strip.height < 4:
            continue
        strip = ImageOps.autocontrast(strip.convert("RGB"))
        target_w = max(64, round(strip.width * target_h / strip.height))
        strip = strip.resize((target_w, target_h), LANCZOS)
        prepared = time.perf_counter()
        with _OCR_ENGINE_LOCK:
            lock_acquired = time.perf_counter()
            result = _OCR_ENGINE(np.asarray(strip), use_det=False,
                                 use_cls=False, use_rec=True)
        inferred = time.perf_counter()
        texts = tuple(getattr(result, "txts", ()) or ())
        confidences = tuple(getattr(result, "scores", ()) or ())
        stages.append({
            "prepare_ms": round((prepared - stage_started) * 1000, 1),
            "lock_ms": round((lock_acquired - prepared) * 1000, 1),
            "infer_ms": round((inferred - lock_acquired) * 1000, 1),
            "match_ms": 0.0,
        })
        for index, raw in enumerate(texts):
            confidence = (float(confidences[index])
                          if index < len(confidences) else 0.0)
            name, score = find_card_by_ocr(raw)
            if name and confidence >= 0.70:
                stages[-1]["match_ms"] = round(
                    (time.perf_counter() - inferred) * 1000, 1)
                _OCR_PROFILE.value = stages
                return name, score, raw
    _OCR_PROFILE.value = stages
    return None, 0.0, None


def ocr_name(crop, skew=0.0):
    """Read an MTG title, preferring resident sub-25 ms PP-OCRv6."""
    if init_ocr():
        try:
            return _rapid_ocr_name(crop, skew)
        except Exception as exc:
            log(f"RapidOCR scan failed: {exc}")
            return None, 0.0, None
    return _ocr_name_tesseract(crop, skew)


# ------------------------------------------------------------- fingerprints
def card_fingerprint(crop):
    """Transient fingerprint of the artwork, used only by auto-scan.

    A whole-card fingerprint is dominated by the shared MTG border, title,
    and text-box layout: unrelated cards measured above 0.96 and suppressed
    valid scans. The central artwork region separates the tested cards
    strongly (<0.52) while consecutive views of one card remain >=0.99.
    """
    crop = crop.convert("RGB")
    w, h = crop.size
    art = crop.crop((int(0.08 * w), int(0.14 * h),
                     int(0.92 * w), int(0.58 * h)))
    arr = np.asarray(art.resize(FP_WH, LANCZOS), dtype=np.float32)
    vector = arr.ravel()
    vector -= vector.mean()
    norm = float(np.linalg.norm(vector))
    return vector / norm if norm > 1e-9 else None

def fp_sim(a, b):
    return float(np.dot(a, b))

# ---------------------------------------------------------------- oracle DB
ORACLE = set()         # exact searchable physical card-face titles
PRINTINGS = {}         # normalized set:collector -> exact printing dict
PRINTINGS_BY_ID = {}
PRINTINGS_BY_TITLE = defaultdict(list)
PRINTINGS_BY_TITLE_NUMBER = defaultdict(list)
# (title, set as printed, number as printed) -> printings. Reprint-sheet sets
# (The List / Mystery Booster 2, Scryfall 'plst', numbers like 'ODY-129')
# print the ORIGINAL footer; their physical footer is the original's.
PRINTINGS_BY_TITLE_PHYSICAL = defaultdict(list)
SET_MAX = {}   # physical set -> highest plain collector number (N/T check)
_SHEET_NUMBER = re.compile(r"^([a-z0-9]{2,6})-0*(\d+[a-z]?)[^a-z0-9]*$", re.I)


def physical_footer(printing, set_codes=None):
    """(set, number) the card physically prints in its footer.

    Data-driven: a number '<SET>-<N>' whose prefix is ANOTHER known set code
    is a reprint-sheet card carrying that set's footer. Printings that share
    a title and a physical footer form a collision group that footer OCR can
    never split."""
    codes = set_codes if set_codes is not None else SET_CODE_LOOKUP
    num = str(printing.get("num") or "")
    match = _SHEET_NUMBER.match(num)
    if match and match.group(1).lower() != printing.get("set") \
            and match.group(1).lower() in codes:
        return match.group(1).lower(), normalize_collector(match.group(2))
    return printing.get("set"), normalize_collector(num)
UNIQUE_ALIASES_BY_CANONICAL = defaultdict(list)
SET_CODES = []
SET_CODE_LOOKUP = set()
SET_CODE_LENGTHS = ()
SET_CODE_RANK = {}
EXCLUDED_NAMES = set() # legacy-index token/emblem/non-card insert names
NORM_MAP = {}          # normalized name -> exact name
NORM_LIST = []         # normalized names, stable integer IDs
NGRAM_INDEX = defaultdict(list)  # trigram -> NORM_LIST IDs

def norm_name(s):
    # OCR engines may return accented or ASCII-folded card titles. NFKD
    # folding makes names such as Nazgûl compare as "nazgul".
    s = unicodedata.normalize("NFKD", str(s).lower().replace("\u2019", "'"))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()

def _name_grams(s):
    """Boundary-aware trigrams used to shortlist fuzzy name candidates."""
    s = "  " + s + "  "
    return set(s[i:i + 3] for i in range(len(s) - 2))


def _intern_json_object(obj):
    """Deduplicate repeated JSON string values while the decoder is running.

    Printing records repeat names, rules text, set names, layouts, and other
    strings thousands of times. Interning at decode time avoids retaining a
    separate Python string for every printing and materially lowers the
    resident index size without changing its schema.
    """
    for key, value in obj.items():
        if isinstance(value, str):
            obj[key] = sys.intern(value)
        elif isinstance(value, list):
            obj[key] = [sys.intern(item) if isinstance(item, str) else item
                        for item in value]
    return obj


def load_oracle():
    global ORACLE
    title_path = (ORACLE_TITLES_JSON if os.path.exists(ORACLE_TITLES_JSON)
                  else ORACLE_JSON)
    if not os.path.exists(title_path):
        log(f"WARNING: oracle index missing at {title_path}")
        return
    t0 = time.time()
    with open(title_path, "r", encoding="utf-8") as f:
        raw_oracle = json.load(f)
    EXCLUDED_NAMES.clear()
    if os.path.exists(ORACLE_META_JSON):
        try:
            with open(ORACLE_META_JSON, "r", encoding="utf-8") as f:
                metadata = json.load(f)
            EXCLUDED_NAMES.update(
                norm_name(name) for name in metadata.get("excluded_titles", [])
            )
        except Exception as exc:
            log(f"oracle metadata load failed: {exc}")
    if isinstance(raw_oracle, list):
        ORACLE = {sys.intern(str(name)) for name in raw_oracle if name}
    else:
        # Backward-compatible fallback for an index created before the compact
        # title file was introduced. Preserve the old runtime safety filter.
        ORACLE = set()
        for name, card in raw_oracle.items():
            type_line = (card.get("type") or "").strip().lower()
            layout = (card.get("layout") or "").strip().lower()
            non_card_insert = (re.match(r"^(token|emblem)\b", type_line)
                               or type_line in {"card", "art card"}
                               or layout in {"token", "double_faced_token",
                                             "emblem", "art_series", "front_card"})
            if non_card_insert:
                EXCLUDED_NAMES.add(norm_name(name))
                continue
            ORACLE.add(sys.intern(name))
    NORM_MAP.clear()
    NORM_LIST.clear()
    NGRAM_INDEX.clear()
    for name in ORACLE:
        normalized = norm_name(name)
        NORM_MAP[normalized] = name
        name_id = len(NORM_LIST)
        NORM_LIST.append(normalized)
        for gram in _name_grams(normalized):
            NGRAM_INDEX[gram].append(name_id)
    log(f"oracle index loaded: {len(ORACLE)} searchable physical card faces "
        f"({len(EXCLUDED_NAMES)} legacy token/insert names excluded) in "
        f"{time.time() - t0:.1f}s")


def normalize_collector(value):
    value = str(value or "").strip().lower()
    match = re.fullmatch(r"0*(\d+)([a-z]*)", value)
    if not match:
        return value
    return (match.group(1).lstrip("0") or "0") + match.group(2)


def load_printings():
    """Load exact physical printings and build title+number fallback keys."""
    global PRINTINGS, PRINTINGS_BY_ID, SET_CODES
    global SET_CODE_LOOKUP, SET_CODE_LENGTHS, SET_CODE_RANK
    if not os.path.exists(PRINTING_JSON):
        log("WARNING: exact printing index missing; camera art will be used")
        return
    t0 = time.time()
    with open(PRINTING_JSON, "r", encoding="utf-8") as f:
        PRINTINGS = json.load(f, object_hook=_intern_json_object)
    PRINTINGS_BY_ID = {
        printing["id"]: printing for printing in PRINTINGS.values()
        if printing.get("id")
    }
    # Paper titles the Oracle title list lacks. Scryfall's oracle-cards bulk
    # keeps ONE representative printing per card; when that one is digital
    # (Smokestack -> VMA, Survival of the Fittest, Taiga...) the oracle
    # builder drops the title and lists it as excluded, so OCR of a real
    # paper card could never match (2026-10-07: Smokestack looped 10-15 s).
    # Every printing here already passed is_scannable_physical_card, so its
    # printed face names are real, scannable titles: index them. Data-driven,
    # no per-card list. Env CARDSCAN_PAPER_TITLES=0 restores the old index.
    added_paper = 0
    if os.environ.get("CARDSCAN_PAPER_TITLES", "1") != "0":
        for printing in PRINTINGS.values():  # before aliases (review R1-SF2)
            faces = [f.get("name") for f in printing.get("faces") or []]
            for title in [n for n in faces if n] or [printing.get("name")]:
                if not title or title in ORACLE:
                    continue
                normalized = norm_name(title)
                if not normalized or normalized in NORM_MAP:
                    continue
                ORACLE.add(sys.intern(title))
                EXCLUDED_NAMES.discard(normalized)
                NORM_MAP[normalized] = title
                name_id = len(NORM_LIST)
                NORM_LIST.append(normalized)
                for gram in _name_grams(normalized):
                    NGRAM_INDEX[gram].append(name_id)
                added_paper += 1
        log(f"paper titles missing from the oracle list indexed: {added_paper}")

    PRINTINGS_BY_TITLE.clear()
    PRINTINGS_BY_TITLE_NUMBER.clear()
    alias_targets = defaultdict(set)
    for printing in PRINTINGS.values():
        number = normalize_collector(printing.get("num"))
        canonical = printing.get("name")
        printing_titles = set()
        for alias in printing.get("aliases") or [canonical]:
            if alias:
                normalized_alias = norm_name(alias)
                PRINTINGS_BY_TITLE_NUMBER[(normalized_alias, number)].append(printing)
                if normalized_alias not in printing_titles:
                    PRINTINGS_BY_TITLE[normalized_alias].append(printing)
                    printing_titles.add(normalized_alias)
                if canonical in ORACLE and normalized_alias != norm_name(canonical):
                    alias_targets[normalized_alias].add(canonical)
        for face in printing.get("faces") or []:
            face_name = face.get("name")
            if face_name not in ORACLE:
                continue
            for field in ("printed_name", "flavor_name"):
                alias = face.get(field)
                if alias and norm_name(alias) != norm_name(face_name):
                    alias_targets[norm_name(alias)].add(face_name)

    UNIQUE_ALIASES_BY_CANONICAL.clear()
    for normalized_alias, matches in PRINTINGS_BY_TITLE.items():
        if len(matches) != 1:
            continue
        printing = matches[0]
        canonical_norm = norm_name(printing.get("name"))
        if normalized_alias != canonical_norm:
            UNIQUE_ALIASES_BY_CANONICAL[canonical_norm].append(
                (normalized_alias, printing))

    # Scryfall's Oracle bulk has canonical names only. Physical crossover
    # treatments can instead print a flavor name prominently and relegate the
    # canonical name to a subtitle (for example Panther Idol / Mind's Eye).
    # Add only aliases that map unambiguously to one canonical Oracle card.
    added_aliases = 0
    for normalized, targets in alias_targets.items():
        if len(targets) != 1 or normalized in NORM_MAP:
            continue
        NORM_MAP[normalized] = next(iter(targets))
        name_id = len(NORM_LIST)
        NORM_LIST.append(normalized)
        for gram in _name_grams(normalized):
            NGRAM_INDEX[gram].append(name_id)
        added_aliases += 1
    if os.path.exists(PRINTING_META_JSON):
        with open(PRINTING_META_JSON, "r", encoding="utf-8") as f:
            SET_CODES = sorted(json.load(f).get("set_codes", []),
                               key=len, reverse=True)
    else:
        SET_CODES = sorted({key.split(":", 1)[0] for key in PRINTINGS},
                           key=len, reverse=True)
    SET_CODE_LOOKUP = set(SET_CODES)
    SET_CODE_LENGTHS = tuple(sorted({len(code) for code in SET_CODES},
                                    reverse=True))
    SET_CODE_RANK = {code: rank for rank, code in enumerate(SET_CODES)}
    PRINTINGS_BY_TITLE_PHYSICAL.clear()
    all_codes = SET_CODE_LOOKUP | {p.get("set") for p in PRINTINGS.values()}
    for title, matches in PRINTINGS_BY_TITLE.items():
        for printing in matches:
            pset, pnum = physical_footer(printing, all_codes)
            printing["_phys"] = (pset, pnum)
            PRINTINGS_BY_TITLE_PHYSICAL[(title, pset, pnum)].append(printing)
    SET_MAX.clear()
    for printing in PRINTINGS.values():
        pset, pnum = printing.get("_phys") or physical_footer(printing, all_codes)
        if str(pnum).isdigit():
            SET_MAX[pset] = max(SET_MAX.get(pset, 0), int(pnum))
    log(f"printing index loaded: {len(PRINTINGS)} exact printings, "
        f"{added_aliases} unambiguous printed/flavor aliases in "
        f"{time.time() - t0:.1f}s")


def find_card_by_ocr(ocr_text, threshold=NAME_MATCH_MIN):
    """Fuzzy-match OCR against Oracle names using a trigram shortlist.

    The old implementation compared every OCR variant with thousands of
    names in Python. This index keeps the same final SequenceMatcher scoring
    but normally reduces the shortlist to at most 1,200 likely names.
    """
    if not ocr_text:
        return None, 0.0
    q = norm_name(ocr_text)
    if not q or q in EXCLUDED_NAMES:
        return None, 0.0
    if q in NORM_MAP:
        return NORM_MAP[q], 1.0

    queries = [q]
    parts = q.split()
    for drop, max_noise in ((1, 4), (2, 7)):
        if len(parts) > drop:
            dropped = "".join(parts[:drop])
            tail = " ".join(parts[drop:])
            # Only discard short leading OCR debris. Dropping a long first
            # word turned "[corrupt] Relic" into a confident Relic Axe match
            # even when the actual card was Cryogen Relic.
            if (len(dropped) <= max_noise and len(tail) >= 4
                    and tail not in queries):
                queries.append(tail)

    # RapidFuzz scans all 33k normalized titles in native code in ~2 ms,
    # which is faster than building the old Python trigram shortlist. Keep
    # the index below only for installations missing the optional accelerator.
    if rapidfuzz_process is not None:
        best, best_r, best_margin = None, 0.0, 0.0
        for query_i, query in enumerate(queries):
            found = rapidfuzz_process.extract(
                query, NORM_LIST, scorer=rapidfuzz_fuzz.ratio,
                score_cutoff=60.0, limit=2)
            if not found:
                continue
            cand, score, _name_id = found[0]
            penalty = 1.0 if query_i == 0 else 0.99
            ratio = score * 0.01 * penalty
            runner_up = found[1][1] * 0.01 * penalty if len(found) > 1 else 0.0
            if ratio > best_r:
                best_r, best = ratio, cand
                best_margin = ratio - runner_up
        # Long names remain unambiguous despite a few missed letters. This
        # margin rule accepts the clearly separated live Syr Gwyn read at
        # 0.88 while still requiring the strict 0.90 floor for short names.
        accepted = (best_r >= threshold or
                    (len(q) >= 12 and best_r >= 0.86
                     and best_margin >= 0.12))
        if best and accepted:
            return NORM_MAP[best], best_r
        return None, best_r

    counts = Counter()
    for query in queries:
        tolerance = max(4, len(query) // 3)
        for gram in _name_grams(query):
            for name_id in NGRAM_INDEX.get(gram, ()):
                if abs(len(NORM_LIST[name_id]) - len(query)) <= tolerance:
                    counts[name_id] += 1
    if counts:
        candidate_ids = [name_id for name_id, _ in counts.most_common(1200)]
    else:
        tolerance = max(4, len(q) // 3)
        candidate_ids = [i for i, name in enumerate(NORM_LIST)
                         if abs(len(name) - len(q)) <= tolerance]

    eligible = {
        name_id: NORM_LIST[name_id]
        for name_id in candidate_ids
        if not (NORM_LIST[name_id].startswith("a ")
                and not q.startswith("a "))
    }
    best, best_r = None, 0.0
    for query_i, query in enumerate(queries):
        penalty = 1.0 if query_i == 0 else 0.99
        sm = difflib.SequenceMatcher(None, query, autojunk=False)
        for cand in eligible.values():
            sm.set_seq2(cand)
            if sm.quick_ratio() < 0.70:
                continue
            ratio = sm.ratio() * penalty
            if ratio > best_r:
                best_r, best = ratio, cand
    if best and best_r >= threshold:
        return NORM_MAP[best], best_r
    return (NORM_MAP[best], best_r) if best else (None, 0.0)


_SCENE_EARLY_FOOTER_VARIANTS = (
    # A legacy/axis scene ROI can include generous space below the card,
    # moving its first collector line to about 80% of the supplied box.
    (0.00, 0.22, 0.795, 0.825, 160),
)
_FOOTER_COLLECTOR_VARIANTS = (
    # Ordered for staged early exit: current high-footer frames, extended art,
    # then progressively lower legacy/perspective layouts.
    (0.00, 0.38, 0.85, 0.88, 96),
    (0.08, 0.48, 0.865, 0.895, 96),
    (0.00, 0.30, 0.88, 0.92, 96),
    (0.00, 0.45, 0.90, 0.94, 96),
    (0.00, 0.45, 0.92, 0.96, 96),
    (0.00, 0.45, 0.96, 1.00, 96),
    (0.00, 0.32, 0.86, 0.91, 96),
)
_FOOTER_SET_VARIANTS = (
    (0.00, 0.45, 0.90, 0.94, 96),
    (0.00, 0.48, 0.92, 0.97, 96),
    (0.08, 0.48, 0.88, 0.91, 96),
    (0.00, 0.48, 0.95, 0.985, 96),
)


def _recognize_footer_strips(crop, variants, skew):
    raws = []
    for x0, x1, y0, y1, target_h in variants:
        strip = crop.crop((int(crop.width * x0), int(crop.height * y0),
                           int(crop.width * x1), int(crop.height * y1)))
        if strip.width < 8 or strip.height < 4:
            continue
        if abs(skew) >= 0.75:
            strip = strip.rotate(skew, expand=False, resample=Image.BICUBIC,
                                 fillcolor=(0, 0, 0))
        strip = ImageOps.autocontrast(strip.convert("RGB"))
        target_w = max(64, round(strip.width * target_h / strip.height))
        strip = strip.resize((target_w, target_h), LANCZOS)
        with _OCR_ENGINE_LOCK:
            result = _OCR_ENGINE(np.asarray(strip), use_det=False,
                                 use_cls=False, use_rec=True)
        for raw, confidence in zip(
                tuple(getattr(result, "txts", ()) or ()),
                tuple(getattr(result, "scores", ()) or ())):
            if raw and float(confidence) >= 0.55:
                raws.append(raw)
    return raws


def _printing_face(printing, title):
    """Return exact-print data shaped like the existing Oracle UI record."""
    result = dict(printing)
    wanted = norm_name(title)
    for face in printing.get("faces") or []:
        if norm_name(face.get("name")) != wanted:
            continue
        result.update({key: value for key, value in face.items()
                       if value is not None})
        result["full_name"] = printing.get("name")
        return result
    result["full_name"] = printing.get("name")
    if any(norm_name(alias) == wanted
           for alias in printing.get("aliases") or []):
        result["name"] = title
    return result


def _download_reference_image(printing):
    """Populate one trusted Scryfall reference image outside the scan path."""
    card_id = printing.get("id")
    path = os.path.join(CARD_IMAGE_DIR, f"{card_id}.jpg")
    lock = _CARD_IMAGE_LOCKS[hash(card_id) % len(_CARD_IMAGE_LOCKS)]
    try:
        with lock:
            if os.path.exists(path):
                try:
                    body = open(path, "rb").read()
                    if cv2.imdecode(np.frombuffer(body, np.uint8),
                                    cv2.IMREAD_GRAYSCALE) is not None:
                        return
                except OSError:
                    pass
            response = requests.get(printing.get("image"), headers={
                "User-Agent": "BrentMTGCardScan/1.0",
                "Accept": "image/jpeg,image/*;q=0.8",
            }, timeout=20)
            response.raise_for_status()
            body = response.content
            decoded = cv2.imdecode(
                np.frombuffer(body, np.uint8), cv2.IMREAD_GRAYSCALE)
            if decoded is None or len(body) > 12 * 1024 * 1024:
                raise ValueError("invalid reference card image")
            tmp = path + ".reference.tmp"
            with open(tmp, "wb") as stream:
                stream.write(body)
            os.replace(tmp, path)
        # Build descriptors on this background worker so the next auto retry
        # pays only camera matching, not reference extraction.
        _reference_features(printing)
    except Exception as exc:
        log(f"reference image fetch failed for {card_id}: {exc}")
    finally:
        with _REFERENCE_LOCK:
            _REFERENCE_DOWNLOADS.discard(card_id)


def _reference_features(printing):
    card_id = printing.get("id")
    with _REFERENCE_LOCK:
        cached = _REFERENCE_FEATURES.get(card_id)
        if cached is not None:
            _REFERENCE_FEATURES.move_to_end(card_id)
            return cached
    path = os.path.join(CARD_IMAGE_DIR, f"{card_id}.jpg")
    try:
        body = open(path, "rb").read()
    except OSError:
        body = None
    image = (cv2.imdecode(np.frombuffer(body, np.uint8), cv2.IMREAD_GRAYSCALE)
             if body else None)
    if image is None:
        with _REFERENCE_LOCK:
            if card_id not in _REFERENCE_DOWNLOADS:
                _REFERENCE_DOWNLOADS.add(card_id)
                _REFERENCE_EXECUTOR.submit(
                    _download_reference_image, printing)
        return None
    keypoints, descriptors = _REFERENCE_ORB.detectAndCompute(image, None)
    if descriptors is None or len(keypoints) < 20:
        return None
    compact_gray = cv2.resize(image, (336, 468), interpolation=cv2.INTER_AREA)
    value = (image.shape, compact_gray, keypoints, descriptors)
    with _REFERENCE_LOCK:
        _REFERENCE_FEATURES[card_id] = value
        _REFERENCE_FEATURES.move_to_end(card_id)
        while len(_REFERENCE_FEATURES) > 16:
            _REFERENCE_FEATURES.popitem(last=False)
    return value


def _prewarm_cached_reference_features():
    """Warm the most recently used visual references after server startup."""
    try:
        paths = sorted(
            (os.path.join(CARD_IMAGE_DIR, name)
             for name in os.listdir(CARD_IMAGE_DIR)
             if re.fullmatch(r"[0-9a-f-]{36}\.jpg", name)),
            key=os.path.getmtime, reverse=True)[:16]
        warmed = 0
        # Oldest first leaves the newest references at the hot end of the LRU.
        for path in reversed(paths):
            printing = PRINTINGS_BY_ID.get(
                os.path.basename(path).removesuffix(".jpg"))
            if printing and _reference_features(printing) is not None:
                warmed += 1
        if warmed:
            log(f"visual reference cache ready: {warmed} image(s)")
    except Exception as exc:
        log(f"visual reference prewarm failed: {exc}")


def identify_visual_printing(crop, title):
    """Resolve a small ambiguous title set against official card references.

    Artwork establishes the homography; correlation in the title, type,
    rules, and footer regions distinguishes normal, showcase, extended-art,
    and promo frames. Acceptance requires both an absolute score and a clear
    margin, so visually indistinguishable printings remain unresolved.
    """
    if cv2 is None or _REFERENCE_ORB is None or not title:
        return None, {"status": "unavailable"}
    printings = PRINTINGS_BY_TITLE.get(norm_name(title), ())
    if not (2 <= len(printings) <= 8):
        return None, {"status": "not-applicable", "candidates": len(printings)}
    references = []
    loading = 0
    for printing in printings:
        features = _reference_features(printing)
        if features is None:
            loading += 1
        else:
            references.append((printing, features))
    if loading:
        return None, {"status": "loading references", "loading": loading,
                      "candidates": len(printings)}

    camera_gray = cv2.cvtColor(
        np.asarray(crop.convert("RGB")), cv2.COLOR_RGB2GRAY)
    camera_points, camera_descriptors = _REFERENCE_ORB.detectAndCompute(
        camera_gray, None)
    if camera_descriptors is None or len(camera_points) < 20:
        return None, {"status": "insufficient visual features"}
    matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
    scored = []
    for printing, (reference_shape, reference_gray,
                   reference_points, reference_descriptors) in references:
        pairs = matcher.knnMatch(camera_descriptors, reference_descriptors, k=2)
        good = [first for first, second in pairs
                if first.distance < 0.78 * second.distance]
        if len(good) < 8:
            continue
        source_points = np.float32(
            [camera_points[match.queryIdx].pt for match in good])
        target_points = np.float32(
            [reference_points[match.trainIdx].pt for match in good])
        transform, inlier_mask = cv2.findHomography(
            source_points, target_points, cv2.RANSAC, 5.0)
        if transform is None or inlier_mask is None:
            continue
        inliers = int(inlier_mask.sum())
        if inliers < 12:
            continue
        reference_h, reference_w = reference_shape
        scale = np.array([
            [336.0 / reference_w, 0, 0],
            [0, 468.0 / reference_h, 0],
            [0, 0, 1],
        ], dtype=np.float64)
        compact_transform = scale @ transform
        warped = cv2.warpPerspective(
            camera_gray, compact_transform, (336, 468),
            flags=cv2.INTER_LINEAR)
        valid = cv2.warpPerspective(
            np.full(camera_gray.shape, 255, dtype=np.uint8),
            compact_transform, (336, 468), flags=cv2.INTER_NEAREST) > 0
        yy = np.arange(468)[:, None] / 468.0
        xx = np.arange(336)[None, :] / 336.0
        comparison_region = (
            ((yy < 0.13) | ((yy > 0.52) & (yy < 0.99)))
            & (xx > 0.02) & (xx < 0.98) & valid)
        if int(comparison_region.sum()) < 20_000:
            continue
        camera_values = warped[comparison_region].astype(np.float32)
        reference_values = reference_gray[comparison_region].astype(np.float32)
        camera_values -= camera_values.mean()
        reference_values -= reference_values.mean()
        denominator = float(np.linalg.norm(camera_values)
                            * np.linalg.norm(reference_values))
        correlation = (float(np.dot(camera_values, reference_values)
                             / denominator) if denominator > 1e-9 else 0.0)
        score = correlation + min(inliers, 200) / 2000.0
        scored.append((score, correlation, inliers, printing, reference_gray))

    scored.sort(key=lambda item: item[0], reverse=True)
    summary = [{
        "set": item[3].get("set"), "number": item[3].get("num"),
        "score": round(item[0], 3), "correlation": round(item[1], 3),
        "inliers": item[2],
    } for item in scored[:3]]
    if not scored:
        return None, {"status": "no visual match", "scores": summary}
    best = scored[0]
    runner_up = scored[1][0] if len(scored) > 1 else 0.0
    margin = best[0] - runner_up
    reference_similarity = 0.0
    if len(scored) > 1:
        first_reference = scored[0][4].astype(np.float32).ravel()
        second_reference = scored[1][4].astype(np.float32).ravel()
        first_reference -= first_reference.mean()
        second_reference -= second_reference.mean()
        denominator = float(np.linalg.norm(first_reference)
                            * np.linalg.norm(second_reference))
        if denominator > 1e-9:
            reference_similarity = float(np.dot(
                first_reference, second_reference) / denominator)
    # Two official scans above 0.97 differ only in details such as a promo
    # stamp that this camera cannot prove reliably. Never let noise choose one.
    details = {"status": "matched" if (
        best[1] >= 0.72 and best[2] >= 25 and margin >= 0.025
        and reference_similarity < 0.97) else "uncertain",
        "margin": round(margin, 3),
        "reference_similarity": round(reference_similarity, 3),
        "scores": summary}
    if details["status"] != "matched":
        return None, details
    return _printing_face(best[3], title), details


def _footer_numbers(raws):
    """Extract plausible collector numbers without joining set-size digits."""
    numbers = []
    for raw in raws:
        # OCR occasionally prefixes one spurious digit to a zero-padded
        # collector ("00003", "80177"). Physical collector numbers in this
        # index have at most four numeric digits, so retain the trailing four
        # as a validation candidate; title/set lookup must still prove it.
        for run in re.findall(r"\d{5,}", raw):
            number = normalize_collector(run[-4:])
            if number and number not in numbers:
                numbers.append(number)
        # Keep a slash visible: "219/281 U" means collector 219 of a
        # 281-card set. Removing punctuation first incorrectly produced 2192.
        matches = list(re.finditer(
            r"(?<!\d)(\d{1,4}[a-z]?)(?:\s*/\s*\d{1,4})?",
            raw.lower()))
        if not matches:
            compact = re.sub(r"[^a-z0-9]", "", raw.lower())
            matches = list(re.finditer(r"(\d{1,4}[a-z]?)", compact))
        for match in matches:
            token = match.group(1)
            # Retain a real suffix (96z), but also try the digit-only form:
            # rarity letters are often joined by OCR ("330M" -> 330).
            for candidate in (token, re.sub(r"[^0-9]", "", token)):
                number = normalize_collector(candidate)
                if number and number not in numbers:
                    numbers.append(number)
    return numbers


def _footer_codes(raws):
    codes = []
    for raw in raws:
        compact = re.sub(r"[^a-z0-9]", "", raw.lower())
        # Set text may have up to two leading OCR-noise characters. The old
        # implementation searched all ~700 set codes in every OCR string.
        # Probe the handful of possible prefix slices instead, then retain the
        # original SET_CODES priority when more than one code is plausible.
        matches = set()
        for position in range(min(3, len(compact))):
            for length in SET_CODE_LENGTHS:
                candidate = compact[position:position + length]
                if candidate in SET_CODE_LOOKUP:
                    matches.add(candidate)
        if matches:
            code = min(matches, key=SET_CODE_RANK.__getitem__)
            if code not in codes:
                codes.append(code)
    return codes


def _phys(printing):
    return printing.get("_phys") or physical_footer(printing)


def physical_twins(title_norm, printing):
    """Every printing of the title with this printing's physical footer."""
    pset, pnum = _phys(printing)
    twins = PRINTINGS_BY_TITLE_PHYSICAL.get((title_norm, pset, pnum)) or [printing]
    return twins if any(t is printing for t in twins) else [printing] + list(twins)


def _group_of(title_norm, hits):
    """One physical footer named -> its whole collision group, else None."""
    keys = {_phys(p) for p in hits.values()}
    if len(keys) != 1:
        return None
    return physical_twins(title_norm, next(iter(hits.values())))


def _resolve_footer_group(title_norm, codes, numbers):
    """Printings carrying the ONE physical footer the evidence names.

    A list of one is a proven printing; a longer list is a collision group
    (e.g. ODY 129 and The List ODY-129) that only a further discriminator or
    the user may split. None = no single physical footer."""
    title_prints = PRINTINGS_BY_TITLE.get(title_norm, ())
    exact = {}
    for code in codes:
        for number in numbers:
            for printing in PRINTINGS_BY_TITLE_PHYSICAL.get(
                    (title_norm, code, normalize_collector(number)), ()):
                # Same comparison as the old set:number key: the printed
                # number string must match (suffixes included).
                if str(_phys(printing)[1]).lower() == str(normalize_collector(number)).lower():
                    exact[printing.get("id")] = printing
    if exact:
        group = _group_of(title_norm, exact)
        if group is not None:
            return group

    # A collector number can be accepted without readable set text only when
    # title+number identifies one physical footer across the entire index.
    global_matches = {}
    for number in numbers:
        n = normalize_collector(number)
        for printing in title_prints:
            if _phys(printing)[1] == n:
                global_matches[printing.get("id")] = printing
    if global_matches:
        return _group_of(title_norm, global_matches)

    # A readable set code is often fine while the tiny collector digits drop
    # one character ("15" for 150). When the title has exactly one physical
    # footer in exactly one of the read sets, that set already proves it.
    # Sets with several printings of the title (showcase/retro variants)
    # still need the number.
    if codes and len(title_prints) > 1:
        in_set = {}
        for code in codes:
            hits = [p for p in title_prints if _phys(p)[0] == code]
            if len({_phys(p) for p in hits}) == 1:
                in_set[hits[0].get("id")] = hits[0]
            elif len(hits) > 1:
                return None
        if in_set:
            return _group_of(title_norm, in_set)
    return None


def _resolve_footer_candidates(title_norm, codes, numbers):
    """Return one printing only when footer evidence has one valid identity.

    A collision group (several printings with the same physical footer) is
    NOT one identity: None. Use _resolve_footer_group to see the group."""
    group = _resolve_footer_group(title_norm, codes, numbers)
    return group[0] if group and len(group) == 1 else None


def _strong_numbers(raws):
    """Numbers printed as 'N/T' or read in two separate strips (no years)."""
    strong, seen = set(), defaultdict(set)
    for i, raw in enumerate(raws):
        for m in re.finditer(r"(?<![\d/])(\d{1,4})\s*/\s*(\d{2,4})(?![\d/])", raw.lower()):
            if int(m.group(1)) <= int(m.group(2)) * 2 + 50:
                strong.add(normalize_collector(m.group(1)))
        for n in _footer_numbers([raw]):
            seen[n].add(i)
    strong |= {n for n, s in seen.items() if len(s) >= 2 and not re.fullmatch(r"(19|20)\d\d", n)}
    return strong


def _strong_conflict(title_norm, printing, raws, held=()):
    """Another physical footer of the title is named by strong evidence.

    held: validated old-frame collector numbers, always strong."""
    mine = _phys(printing)
    twins = {id(p) for p in physical_twins(title_norm, printing)}
    strong = _strong_numbers(raws) | set(held)
    codes, nums = set(_footer_codes(raws)), set(_footer_numbers(raws))
    for other in PRINTINGS_BY_TITLE.get(title_norm, ()):
        if id(other) in twins:
            continue
        oset, onum = _phys(other)
        if onum == mine[1] and oset != mine[0]:
            continue
        if onum in strong or (oset in codes and onum in nums):
            return True
    return False


def _choice_evidence(group, title):
    return [{"id": p.get("id"), "set": p.get("set"), "num": p.get("num"),
             "set_name": p.get("set_name"), "image": p.get("image")}
            for p in group]


def identify_unique_ocr_printing(ocr_text, resolved_title):
    """Resolve a uniquely printed flavor/alternate title from a fuzzy read."""
    if not ocr_text or not resolved_title or rapidfuzz_process is None:
        return None
    aliases = UNIQUE_ALIASES_BY_CANONICAL.get(norm_name(resolved_title), ())
    if not aliases:
        return None
    query = norm_name(ocr_text)
    choices = [alias for alias, _printing in aliases]
    found = rapidfuzz_process.extract(
        query, choices, scorer=rapidfuzz_fuzz.ratio,
        score_cutoff=86.0, limit=2)
    if not found:
        return None
    best_alias, score, index = found[0]
    runner_up = found[1][1] if len(found) > 1 else 0.0
    if score < 90.0 and (len(query) < 12 or score - runner_up < 8.0):
        return None
    alias, printing = aliases[index]
    if alias != best_alias:
        return None
    # A unique printed alias still shares its physical footer with any
    # reprint-sheet twin (review R1-B2: 'Leotau Grizalho' ARB 69 / plst
    # ARB-69): leave it to the footer cascade and the user.
    if len(physical_twins(norm_name(resolved_title), printing)) > 1:
        return None
    return _printing_face(printing, resolved_title)


def identify_unique_title_printing(title):
    """Resolve titles that have exactly one physical printing in the index."""
    if not PRINTINGS or not title:
        return None
    matches = PRINTINGS_BY_TITLE.get(norm_name(title), ())
    if len(matches) != 1:
        return None
    return _printing_face(matches[0], title)


def identify_exact_printing(crop, skew, title, early_scene_footer=False):
    """Resolve one exact printing with staged footer OCR and early exit."""
    if not PRINTINGS or _OCR_ENGINE is None or not title:
        return None, {"collector": [], "set": []}
    title_norm = norm_name(title)
    collector_raws, set_raws = [], []

    # Most cards resolve from one or two collector-line reads. Stop as soon as
    # title+footer has exactly one valid physical printing instead of charging
    # every scan for all eleven fallback strips.
    collector_variants = ((_SCENE_EARLY_FOOTER_VARIANTS
                           + _FOOTER_COLLECTOR_VARIANTS)
                          if early_scene_footer
                          else _FOOTER_COLLECTOR_VARIANTS)
    for variant in collector_variants:
        collector_raws.extend(_recognize_footer_strips(
            crop, (variant,), skew))
        numbers = _footer_numbers(collector_raws)
        codes = _footer_codes(collector_raws)
        group = _resolve_footer_group(title_norm, codes, numbers)
        if group and len(group) > 1:
            # A proven footer that several printings share: no further footer
            # pass can split it. Stop and let the user choose.
            return None, {"collector": collector_raws, "set": set_raws,
                          "choices": _choice_evidence(group, title)}
        printing = group[0] if group else None
        if printing:
            return _printing_face(printing, title), {
                "collector": collector_raws, "set": set_raws,
                "set_code": printing.get("set"),
                "collector_number": normalize_collector(printing.get("num")),
            }

    # Set-line passes are needed only when the number is shared across sets or
    # a combined low footer strip produced the first usable number.
    for variant in _FOOTER_SET_VARIANTS:
        set_raws.extend(_recognize_footer_strips(crop, (variant,), skew))
        all_raws = collector_raws + set_raws
        numbers = _footer_numbers(all_raws)
        codes = _footer_codes(all_raws)
        group = _resolve_footer_group(title_norm, codes, numbers)
        if group and len(group) > 1:
            # A proven footer that several printings share: no further footer
            # pass can split it. Stop and let the user choose.
            return None, {"collector": collector_raws, "set": set_raws,
                          "choices": _choice_evidence(group, title)}
        printing = group[0] if group else None
        if printing:
            return _printing_face(printing, title), {
                "collector": collector_raws, "set": set_raws,
                "set_code": printing.get("set"),
                "collector_number": normalize_collector(printing.get("num")),
            }
    return None, {"collector": collector_raws, "set": set_raws}


def upward_scene_hypotheses(image, box):
    """Recover a colored title bar omitted by a bright-face scene box.

    In a wide scene, a red or dark title bar may not join the bright art/text
    component used to infer the card. These standard-aspect alternatives move
    upward relative to that detected card and are tried only when its title is
    unreadable; no camera coordinates are involved.
    """
    x, y, w, h = box
    for width_scale, upward_shift in ((1.08, 0.15), (1.12, 0.18)):
        new_w = int(round(w * width_scale))
        new_h = int(round(new_w / CARD_AR))
        new_x = int(round(x - (new_w - w) / 2))
        new_y = int(round(y - upward_shift * h))
        x0, y0 = max(0, new_x), max(0, new_y)
        x1, y1 = min(image.width, new_x + new_w), min(image.height, new_y + new_h)
        if x1 - x0 >= 80 and y1 - y0 >= 100:
            candidate_box = (x0, y0, x1 - x0, y1 - y0)
            yield width_scale, upward_shift, candidate_box, image.crop(
                (x0, y0, x1, y1))


def expanded_card_hypotheses(image, box):
    """Yield geometry-relative crops when an interior-derived box is short.

    Bright text/art regions can imply a standard-aspect box that contains the
    title but truncates a perspective-stretched or stacked card's footer. The
    hypotheses scale from that detected card—not from camera coordinates—and
    exact title+collector validation is required before any is accepted.
    """
    x, y, w, h = box
    for width_scale, height_scale, left_pad in (
            (1.12, 1.25, 0.06),
            (1.08, 1.12, 0.04),
            (1.18, 1.38, 0.09)):
        x0 = max(0, int(round(x - left_pad * w)))
        x1 = min(image.width, int(round(x + (width_scale - left_pad) * w)))
        y1 = min(image.height, int(round(y + height_scale * h)))
        if x1 - x0 >= 80 and y1 - y >= 100:
            yield width_scale, height_scale, image.crop((x0, y, x1, y1))


# ---------------------------------------------------------------- history
class ScanHistory:
    """Log of scanned cards, one entry per unique card (newest first).

    Only identified, scannable Oracle cards can exist here. The first scan
    creates an entry and later scans bump its count. Failed OCR is never
    represented as a card or persisted in history.
    """

    def __init__(self):
        self.entries = []
        self.lock = threading.Lock()
        # load() is called explicitly once in main()

    def load(self):
        if not os.path.exists(HISTORY_JSON):
            old = os.path.join(APP_DIR, "library", "library.json")
            if os.path.exists(old):
                os.makedirs(HISTORY_DIR, exist_ok=True)
                os.replace(old, HISTORY_JSON)
        if not os.path.exists(HISTORY_JSON):
            return
        try:
            with open(HISTORY_JSON, "r", encoding="utf-8") as f:
                data = json.load(f)
            changed_data = False
            seen_ids = set()
            for c in data.get("entries", data.get("cards", [])):
                normalized = norm_name(c.get("name") or "")
                if (normalized == "unidentified"
                        or normalized in EXCLUDED_NAMES
                        or not c.get("scryfall_id")):
                    # Exact printing identity is now a history invariant.
                    # Drop legacy title-only entries rather than retaining a
                    # result with no authoritative artwork.
                    changed_data = True
                    continue
                base_id = c.get("id") or "history-entry"
                unique_id = base_id
                suffix = 2
                while unique_id in seen_ids:
                    unique_id = f"{base_id}-{suffix}"
                    suffix += 1
                if c.get("id") != unique_id:
                    c["id"] = unique_id
                    changed_data = True
                seen_ids.add(unique_id)
                # Older versions persisted a ~70 KB visual fingerprint per
                # card. It was not identity-safe and does not scale to large
                # collections, so migrate it out of history permanently.
                if c.pop("fp_b64", None) is not None:
                    changed_data = True
                c.pop("_fp", None)
                # Normalize old image fields. Legacy title-only Scryfall URLs
                # were representative printings, not proven physical art; do
                # not keep presenting them as exact after this migration.
                if not c.get("image"):
                    c["image"] = c.get("image_url") or (
                        f"/media/library/{c['img']}" if c.get("img") else None)
                if (not c.get("scryfall_id")
                        and str(c.get("image") or "").startswith(
                            "https://cards.scryfall.io/")):
                    c["image"] = None
                    c["set"] = None
                    c["rarity"] = None
                    changed_data = True
                self.entries.append(c)
            self.entries.sort(key=lambda e: e.get("last_seen") or "",
                              reverse=True)
            if changed_data:
                self._save_unlocked()
            log(f"history loaded: {len(self.entries)} card(s)")
        except Exception as e:
            log(f"history load failed: {e}")

    def _save_unlocked(self):
        """Write history.json. Caller must hold self.lock."""
        data = {"entries": [dict(c) for c in self.entries]}
        tmp = HISTORY_JSON + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, HISTORY_JSON)

    def count(self):
        with self.lock:
            return len(self.entries)

    def record(self, name, image, set_name=None, rarity=None,
               scryfall_id=None, set_code=None, collector_number=None):
        """Record one exact printing when known; otherwise one named card."""
        if (not name or norm_name(name) in EXCLUDED_NAMES
                or not scryfall_id or not set_code or not collector_number
                or not image):
            raise ValueError("history accepts exact physical printings only")
        ts = datetime.now().isoformat(timespec="seconds")
        with self.lock:
            i = None
            target = norm_name(name)
            if scryfall_id:
                i = next((j for j, c in enumerate(self.entries)
                          if c.get("scryfall_id") == scryfall_id), None)
                if i is None:
                    # Upgrade one legacy name-only entry to this now-resolved
                    # printing instead of leaving its representative art.
                    i = next((j for j, c in enumerate(self.entries)
                              if not c.get("scryfall_id")
                              and norm_name(c.get("name") or "") == target), None)
            else:
                same_name = [j for j, c in enumerate(self.entries)
                             if norm_name(c.get("name") or "") == target]
                if len(same_name) == 1:
                    i = same_name[0]

            if i is not None:
                c = self.entries[i]
                c["count"] = c.get("count", 1) + 1
                c["last_seen"] = ts
                for key, value in (
                        ("image", image), ("set", set_name),
                        ("rarity", rarity), ("scryfall_id", scryfall_id),
                        ("set_code", set_code),
                        ("collector_number", collector_number)):
                    if value is not None:
                        c[key] = value
                if scryfall_id:
                    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:50]
                    c["id"] = f"{slug}-{set_code or 'set'}-{collector_number or scryfall_id[:8]}"
                self.entries.insert(0, self.entries.pop(i))
                is_new = False
            else:
                slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:50]
                entry_id = (f"{slug}-{set_code}-{collector_number}"
                            if scryfall_id else slug)
                c = {
                    "id": entry_id, "name": name, "image": image,
                    "set": set_name, "set_code": set_code,
                    "collector_number": collector_number,
                    "scryfall_id": scryfall_id, "rarity": rarity,
                    "count": 1, "first_seen": ts, "last_seen": ts,
                }
                self.entries.insert(0, c)
                is_new = True
            self._save_unlocked()
            return dict(c), is_new

    def correct(self, entry_id, name, image, set_name=None, rarity=None):
        """Replace a mistaken history entry with a canonical named card.

        If that canonical card already exists, merge the mistaken entry's
        scan count into it instead of creating a duplicate.
        """
        ts = datetime.now().isoformat(timespec="seconds")
        target_name = norm_name(name)
        with self.lock:
            source_i = next((i for i, c in enumerate(self.entries)
                             if c.get("id") == entry_id), None)
            if source_i is None:
                return None
            existing_i = next((i for i, c in enumerate(self.entries)
                               if i != source_i
                               and norm_name(c.get("name") or "") == target_name),
                              None)
            source = self.entries[source_i]
            if existing_i is not None:
                source = self.entries.pop(source_i)
                if existing_i > source_i:
                    existing_i -= 1
                card = self.entries[existing_i]
                card["count"] = card.get("count", 1) + source.get("count", 1)
                first = [x for x in (card.get("first_seen"),
                                     source.get("first_seen")) if x]
                if first:
                    card["first_seen"] = min(first)
                card["last_seen"] = ts
                self.entries.insert(0, self.entries.pop(existing_i))
            else:
                card = source
                card.update({
                    "id": re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60],
                    "name": name,
                    "image": image,
                    "set": set_name,
                    "rarity": rarity,
                    "last_seen": ts,
                })
                self.entries.insert(0, self.entries.pop(source_i))
            for key, value in (("image", image), ("set", set_name),
                               ("rarity", rarity)):
                if value:
                    card[key] = value
            self._save_unlocked()
            return dict(card)

    def remove(self, entry_id):
        """Permanently remove one history entry by its stable ID."""
        with self.lock:
            index = next((i for i, c in enumerate(self.entries)
                          if c.get("id") == entry_id), None)
            if index is None:
                return False
            self.entries.pop(index)
            self._save_unlocked()
            return True

    def clear(self):
        """Remove every history entry and return the number removed."""
        with self.lock:
            removed = len(self.entries)
            self.entries.clear()
            self._save_unlocked()
            return removed

    def list(self):
        with self.lock:
            return [dict(c) for c in self.entries]

HISTORY = ScanHistory()

# --------------------------------------------------------------- scan core
STATE = {"last": None, "auto": False, "last_auto_fp": None,
         "auto_status": "off", "auto_similarity": None,
         # Browser-camera auto mode sends individual frames. These fields
         # provide two-frame stability and stationary-card suppression without
         # requiring the server to own a camera device.
         "browser_last_fp": None, "browser_candidate_fp": None,
         "browser_candidate_box": None, "browser_candidate_count": 0,
         "browser_absent_since": None, "browser_last_frame": None,
         "browser_last_frame_at": None,
         "browser_last_scene_frame": None, "last_attempt": None,
         "last_batch": None,
         "lock": threading.Lock()}

def set_auto_status(status, similarity=None):
    with STATE["lock"]:
        STATE["auto_status"] = status
        STATE["auto_similarity"] = (round(similarity, 3)
                                    if similarity is not None else None)


def browser_auto_no_card():
    """Rearm browser auto mode after two no-card requests span 150 ms."""
    now = time.time()
    with STATE["lock"]:
        absent = STATE["browser_absent_since"]
        STATE["browser_candidate_fp"] = None
        STATE["browser_candidate_box"] = None
        STATE["browser_candidate_count"] = 0
        if absent is None:
            STATE["browser_absent_since"] = now
        elif now - absent >= 0.15:
            STATE["browser_last_fp"] = None


def browser_auto_gate(box, fingerprint):
    """Return (status, similarity) for a browser-supplied auto frame."""
    if fingerprint is None:
        return "settling", None
    with STATE["lock"]:
        STATE["browser_absent_since"] = None
        previous_card = STATE["browser_last_fp"]
        similarity = (fp_sim(fingerprint, previous_card)
                      if previous_card is not None else None)
        if similarity is not None and similarity >= AUTO_SAME_SIM:
            return "duplicate", similarity

        previous_fp = STATE["browser_candidate_fp"]
        previous_box = STATE["browser_candidate_box"]
        stable = previous_fp is not None and previous_box is not None
        if stable:
            x, y, w, h = box
            px, py, pw, ph = previous_box
            stable = (
                abs(x - px) <= 0.04 * max(w, pw)
                and abs(y - py) <= 0.04 * max(h, ph)
                and abs(w - pw) <= 0.04 * max(w, pw)
                and abs(h - ph) <= 0.04 * max(h, ph)
                and fp_sim(fingerprint, previous_fp) >= 0.90
            )
        STATE["browser_candidate_count"] = (
            STATE["browser_candidate_count"] + 1 if stable else 1)
        STATE["browser_candidate_fp"] = fingerprint
        STATE["browser_candidate_box"] = tuple(box)
        if STATE["browser_candidate_count"] < 2:
            return "settling", similarity
        return "scan", similarity


def browser_auto_commit(fingerprint):
    with STATE["lock"]:
        STATE["browser_last_fp"] = fingerprint
        STATE["browser_candidate_fp"] = None
        STATE["browser_candidate_box"] = None
        STATE["browser_candidate_count"] = 0


def scan_image(image, source="image", started=None, pick_ms=0,
               box_hint=None, sharpness_hint=None, auto_mode=False,
               title_hint=None, title_text=None, title_score=1.0,
               printing_hint=None, printing_evidence=None,
               printing_checked=False):
    """Source-independent scan core used by USB and uploaded/mobile frames.

    Auto mode supplies the scorer's exact-frame box and sharpness. Reusing
    those values avoids decoding a second full 4K grayscale frame and running
    the same connected-component detector twice.
    """
    t0 = started or time.time()
    scene_offset_geometry = (
        source in {"scene-card", "scene-batch"} and box_hint is not None
        and (int(box_hint[0]) > 0 or int(box_hint[1]) > 0))
    image = ImageOps.exif_transpose(image).convert("RGB")
    orientation = 0
    base_image = image
    gray = None
    if box_hint is not None:
        box = tuple(box_hint)
        best_score = 0.0
        rotations = ()
        t_ready = time.time()
    else:
        gray = gray_of(image)
        t_ready = time.time()
        if source in {"usb-camera", "browser-camera", "scene-card"}:
            box = detect_card_bbox(gray)
            rotations = (90, -90, 180) if not box else ()
            best_score = 0.0
        else:
            # A phone upload may itself have a card-like portrait aspect while
            # the card is sideways. Score every right-angle orientation rather
            # than accepting that full-frame fallback prematurely.
            box, best_score = detect_card_bbox(gray, with_score=True)
            # A high-confidence silhouette is already orientation evidence.
            rotations = () if box and best_score >= 4.05 else (90, -90, 180)
    for angle in rotations:
        rotated = base_image.rotate(angle, expand=True)
        rotated_gray = gray_of(rotated)
        rotated_box, score = detect_card_bbox(rotated_gray, with_score=True)
        if rotated_box and (not box or score > best_score):
            image, gray, box, orientation, best_score = (
                rotated, rotated_gray, rotated_box, angle, score)
    t_detect = time.time()
    if not box:
        if auto_mode:
            browser_auto_no_card()
        return {"ok": False, "error": "card bounding box not detected",
                "no_card": True,
                "timings": {"total_ms": int((time.time() - t0) * 1000)}}
    x, y, w, h = box
    crop = image.crop((x, y, x + w, y + h))
    if gray is None:
        crop_gray = gray_of(crop)
        local_box = (0, 0, crop.width, crop.height)
        sharpness = (float(sharpness_hint) if sharpness_hint is not None
                     else box_sharpness(crop_gray, local_box))
        skew = estimate_card_skew(crop_gray, local_box)
    else:
        sharpness = box_sharpness(gray, box)
        skew = estimate_card_skew(gray, box)
    t_crop = time.time()

    if auto_mode and sharpness < AUTO_SHARP_FLOOR:
        return {
            "ok": False, "settling": True, "out_of_focus": True,
            "error": "waiting for focus", "box": list(box),
            "sharpness": round(sharpness, 2),
            "timings": {"total_ms": int((time.time() - t0) * 1000)},
        }

    auto_fingerprint = card_fingerprint(crop) if auto_mode else None
    if auto_mode:
        gate, similarity = browser_auto_gate(box, auto_fingerprint)
        if gate != "scan":
            return {
                "ok": False,
                gate: True,
                "error": "same card" if gate == "duplicate" else "settling",
                "similarity": (round(similarity, 3)
                               if similarity is not None else None),
                "box": list(box),
                "sharpness": round(sharpness, 2),
                "timings": {"total_ms": int((time.time() - t0) * 1000)},
            }

    ocr_crop, rectified = rectify_rotated_card(crop, skew)
    ocr_skew = 0.0 if rectified else skew

    t_ocr_start = time.time()
    title_geometry = None
    top_edge_title = (source == "scene-card" and _OCR_ENGINE is not None
                      and y <= 0.06 * image.height)
    if title_hint:
        name, ocr_score, ocr_txt = title_hint, float(title_score), title_text
    elif top_edge_title:
        name, ocr_score, ocr_txt = _rapid_ocr_scene_top(image)
        if name:
            title_geometry = {"top_edge": True}
    else:
        name, ocr_score, ocr_txt = ocr_name(ocr_crop, ocr_skew)
    # A failed top-edge probe is not evidence that the card box is wrong.
    # Try the normal title windows before moving or truncating its geometry.
    if not name and top_edge_title and not title_hint:
        name, ocr_score, ocr_txt = ocr_name(ocr_crop, ocr_skew)
    if not name and source == "scene-card" and _OCR_ENGINE is not None \
            and not top_edge_title and not title_hint:
        name, ocr_score, ocr_txt = _rapid_ocr_scene_top(image)
        if name:
            title_geometry = {"top_edge": True}
    if not name and source == "scene-card" and not title_hint:
        for width_scale, upward_shift, candidate_box, candidate_crop in \
                upward_scene_hypotheses(image, box):
            candidate_gray = gray_of(candidate_crop)
            candidate_local_box = (
                0, 0, candidate_crop.width, candidate_crop.height)
            candidate_skew = estimate_card_skew(
                candidate_gray, candidate_local_box)
            candidate_ocr_crop, candidate_rectified = \
                rectify_rotated_card(candidate_crop, candidate_skew)
            candidate_ocr_skew = 0.0 if candidate_rectified else candidate_skew
            candidate_name, candidate_score, candidate_text = ocr_name(
                candidate_ocr_crop, candidate_ocr_skew)
            if candidate_name:
                box, crop = candidate_box, candidate_crop
                ocr_crop, rectified = candidate_ocr_crop, candidate_rectified
                skew, ocr_skew = candidate_skew, candidate_ocr_skew
                sharpness = box_sharpness(candidate_gray, candidate_local_box)
                name, ocr_score, ocr_txt = (
                    candidate_name, candidate_score, candidate_text)
                title_geometry = {
                    "width": width_scale, "upward": upward_shift,
                }
                break

    fname = f"scan_{now_ts()}_{int(time.time() * 1000) % 1000:03d}.jpg"
    fpath = os.path.join(OUT_DIR, fname)

    # Preserve the selected diagnostic crop without expensive enhancement.
    # Headless sidecars (CARDSCAN_KEEP_CAPTURES=0) skip it: the crop is only
    # for the standalone UI, and would otherwise accumulate forever.
    if os.environ.get("CARDSCAN_KEEP_CAPTURES", "1") == "0":
        from concurrent.futures import Future
        save_future = Future()
        save_future.set_result(None)
    else:
        save_future = _SAVE_EXECUTOR.submit(
            lambda im: im.save(fpath, quality=90), ocr_crop.copy())
    oracle_card = bool(name and name in ORACLE)
    if printing_checked:
        exact_card = dict(printing_hint) if printing_hint is not None else None
        footer_ocr = dict(printing_evidence or {})
    else:
        exact_card = identify_unique_title_printing(name) if oracle_card else None
        unique_resolution = "unique physical printing"
        if exact_card is None and oracle_card:
            exact_card = identify_unique_ocr_printing(ocr_txt, name)
            unique_resolution = "unique printed title"
        if exact_card is not None:
            footer_ocr = {
                "collector": [], "set": [],
                "set_code": exact_card.get("set"),
                "collector_number": normalize_collector(exact_card.get("num")),
                "resolved_by": unique_resolution,
            }
        else:
            footer_ocr = {}
            visual_details = None
            # Collector OCR is cheap and authoritative. Correct scene geometry
            # preserves the black footer, so try it before feature matching.
            if oracle_card:
                exact_card, footer_ocr = identify_exact_printing(
                    ocr_crop, ocr_skew, name,
                    early_scene_footer=scene_offset_geometry)
            visual_budget = (source == "scene-card"
                             and not footer_ocr.get("choices")
                             and time.time() - t0 < SCAN_DEADLINE_S - 0.35)
            if oracle_card and exact_card is None and visual_budget:
                reference_crop = (image if (title_geometry or {}).get("top_edge")
                                  else ocr_crop)
                exact_card, visual_details = identify_visual_printing(
                    reference_crop, name)
                # Footer twins (reprint sheets) share the official art scan;
                # a visual match never picks between them.
                if exact_card is not None and len(physical_twins(
                        norm_name(name), PRINTINGS_BY_ID.get(exact_card.get("id"), exact_card))) > 1:
                    exact_card = None
                    visual_details = dict(visual_details or {}, status="footer twins")
                if exact_card is not None:
                    footer_ocr = {
                        "collector": [], "set": [],
                        "visual": visual_details,
                        "set_code": exact_card.get("set"),
                        "collector_number": normalize_collector(
                            exact_card.get("num")),
                        "resolved_by": "title+visual printing",
                    }
                else:
                    footer_ocr["visual"] = visual_details
    if (oracle_card and exact_card is None and not footer_ocr.get("choices")
            and source not in {"scene-card", "scene-batch"}):
        for width_scale, height_scale, expanded_crop in \
                expanded_card_hypotheses(image, box):
            if time.time() - t0 >= SCAN_DEADLINE_S - 0.12:
                break
            candidate, candidate_footer = identify_exact_printing(
                expanded_crop, skew, name)
            if candidate_footer.get("choices"):
                footer_ocr = candidate_footer
                break
            if candidate is not None:
                exact_card, footer_ocr = candidate, candidate_footer
                footer_ocr["geometry_scale"] = {
                    "width": width_scale, "height": height_scale,
                }
                break
    if title_geometry is not None:
        footer_ocr["title_geometry"] = title_geometry
    card = exact_card
    printing_exact = exact_card is not None
    unresolved_printing = oracle_card and exact_card is None
    t_ocr = time.time()
    save_future.result()
    t_background = time.time()

    # Fingerprints deliberately do not assign identities. Different MTG
    # cards share enough frame/layout structure to score above 0.9, and a
    # wrong confident result is worse than returning no match.
    matched_via = (footer_ocr.get("resolved_by")
                   if printing_exact and footer_ocr.get("resolved_by")
                   else "title+set+collector" if printing_exact else None)
    deadline_exceeded = time.time() - t0 > SCAN_DEADLINE_S

    if not name or card is None or deadline_exceeded:
        # An uncertain or late attempt is invisible: no history object, no
        # published result, and no retained capture. Auto retries privately.
        try:
            os.remove(fpath)
        except OSError:
            pass
        t_failed = time.time()
        return {
            "ok": False,
            "retry": True,
            "error": ("scan exceeded 900 ms deadline" if deadline_exceeded
                      else "printing needs a choice" if (
                          unresolved_printing and footer_ocr.get("choices"))
                      else "exact printing not resolved" if unresolved_printing
                      else "no confident card match"),
            "printing_exact": False,
            "footer_ocr": footer_ocr,
            "ocr": ocr_txt,
            "title": name,
            "title_score": round(ocr_score, 3),
            "ocr_backend": _OCR_BACKEND,
            "ocr_profile": getattr(_OCR_PROFILE, "value", None),
            "box": list(box),
            "sharpness": round(sharpness, 2),
            "timings": {
                "pick_ms": pick_ms,
                "prepare_ms": int((t_ready - t0) * 1000) - pick_ms,
                "detect_ms": int((t_detect - t_ready) * 1000),
                "crop_ms": int((t_crop - t_detect) * 1000),
                "ocr_ms": int((t_ocr - t_ocr_start) * 1000),
                "total_ms": int((t_failed - t0) * 1000),
            },
        }

    canonical_name = card.get("name") or name
    printed_name = card.get("flavor_name") or card.get("printed_name")
    visible_name = (f"{printed_name} ({canonical_name})"
                    if printing_exact and printed_name
                    and norm_name(printed_name) != norm_name(canonical_name)
                    else canonical_name)
    entry, is_new = HISTORY.record(
        visible_name, card.get("image"),
        card.get("set_name"), card.get("rarity"),
        scryfall_id=card.get("id"), set_code=card.get("set"),
        collector_number=card.get("num"))
    t_record = time.time()

    result = {
        "ok": True,
        "source": source,
        "file": f"/media/out/{fname}",
        "ts": datetime.now().isoformat(timespec="seconds"),
        "ocr": ocr_txt,
        "ocr_backend": _OCR_BACKEND,
        "ocr_profile": getattr(_OCR_PROFILE, "value", None),
        "identified": {"name": visible_name, "face": name,
                       "printed_name": printed_name,
                       "score": round(ocr_score, 3), "via": matched_via},
        "printing_exact": printing_exact,
        "footer_ocr": footer_ocr,
        "card": card,
        "history": {"entry": entry, "new": is_new, "recorded": True},
        "box": list(box),
        "orientation": orientation,
        "skew": round(skew, 2),
        "rectified": rectified,
        "sharpness": round(sharpness, 2),
        "timings": {
            "pick_ms": pick_ms,
            "prepare_ms": int((t_ready - t0) * 1000) - pick_ms,
            "detect_ms": int((t_detect - t_ready) * 1000),
            "crop_ms": int((t_crop - t_detect) * 1000),
            "ocr_ms": int((t_ocr - t_ocr_start) * 1000),
            "background_ms": int((t_background - t_crop) * 1000),
            "record_ms": int((t_record - t_background) * 1000),
            "total_ms": int((t_record - t0) * 1000),
        },
    }
    with STATE["lock"]:
        STATE["last"] = result
    if auto_mode:
        browser_auto_commit(auto_fingerprint)
    return result

def run_scan(camera, manual=True):
    """Scan the newest USB-camera frame; never select an older card frame."""
    t0 = time.time()
    # Auto uses the exact frame whose focus/box/artwork passed the stability
    # gates and reuses that frame's detector work. Manual scans use the
    # freshest frame and independently detect it.
    box_hint, sharpness_hint = None, None
    if camera and not manual:
        jpeg, box_hint, sharpness_hint = camera.latest_scored_snapshot()
    else:
        jpeg = camera.latest_jpeg() if camera else None
    if not jpeg:
        return {"ok": False, "error": "camera frame not available",
                "timings": {"total_ms": int((time.time() - t0) * 1000)}}
    t_pick = time.time()
    camera.scan_busy.set()
    try:
        image = Image.open(io.BytesIO(jpeg))
        return scan_image(image, source="usb-camera", started=t0,
                          pick_ms=int((t_pick - t0) * 1000),
                          box_hint=box_hint, sharpness_hint=sharpness_hint)
    except Exception as exc:
        return {"ok": False, "error": f"invalid camera frame: {exc}",
                "timings": {"total_ms": int((time.time() - t0) * 1000)}}
    finally:
        camera.scan_busy.clear()

def scan_uploaded(raw, source="uploaded-image", auto_mode=False,
                  box_hint=None, quad_hint=None):
    """Decode and scan a browser upload or browser-camera frame."""
    t0 = time.time()
    if not raw:
        return {"ok": False, "error": "empty image upload"}
    image = Image.open(io.BytesIO(raw))
    if image.width * image.height > MAX_IMAGE_PIXELS:
        raise ValueError("image exceeds 50 megapixels")
    image.load()  # validate the compressed payload while the scan lock is held
    if quad_hint is not None:
        quad = np.asarray(quad_hint, dtype=np.float32).reshape(4, 2)
        if (quad[:, 0].min() < 0 or quad[:, 1].min() < 0
                or quad[:, 0].max() >= image.width
                or quad[:, 1].max() >= image.height):
            raise ValueError("invalid card crop quadrilateral")
        image = _warp_card_quad(image, quad)
        box_hint = (0, 0, image.width, image.height)
    if box_hint is not None:
        x, y, w, h = map(int, box_hint)
        if (x < 0 or y < 0 or w < 40 or h < 60
                or x + w > image.width or y + h > image.height):
            raise ValueError("invalid card crop box")
        box_hint = (x, y, w, h)
    return scan_image(image, source=source, started=t0, auto_mode=auto_mode,
                      box_hint=box_hint)


def _scene_signature(image, box=None):
    """Compact normalized artwork vector for cross-frame duplicate checks."""
    if box is None:
        crop = image
        w, h = crop.size
    else:
        x, y, w, h = box
        crop = image.crop((x, y, x + w, y + h))
    art = crop.crop((int(0.08 * w), int(0.14 * h),
                     int(0.92 * w), int(0.58 * h)))
    sample = np.asarray(art.resize((12, 8), LANCZOS), dtype=np.float32)
    vector = sample.ravel()
    vector -= vector.mean()
    norm = float(np.linalg.norm(vector))
    if norm <= 1e-9:
        return []
    return np.rint(vector * (1000.0 / norm)).astype(np.int16).tolist()


def detect_uploaded_scene(raw, keep_images=False):
    """Detect and assess every complete card candidate in one overview."""
    started = time.time()
    if not raw:
        return {"ok": False, "error": "empty scene upload"}
    image = Image.open(io.BytesIO(raw))
    if image.width * image.height > MAX_IMAGE_PIXELS:
        raise ValueError("image exceeds 50 megapixels")
    image.load()
    if image.getexif().get(274, 1) != 1:
        image = ImageOps.exif_transpose(image)
    if image.mode != "RGB":
        image = image.convert("RGB")
    prepared = time.time()
    gray = gray_of(image)
    image_array = np.asarray(image)
    candidates = detect_card_bbox(gray, all_candidates=True)
    candidates = _merge_scene_candidates(
        candidates + _closed_face_scene_candidates(image, gray)
        + _border_scene_candidates(image, gray, image_array)
        + _chroma_scene_candidates(image, image_array)
        + _edge_scene_candidates(image, gray), frame=image.size)
    detected = time.time()

    assessed = []
    kept = []
    for number, candidate in enumerate(candidates, 1):
        x, y, w, h = candidate["box"]
        if candidate.get("quad"):
            card_image = _warp_card_quad(image_array, candidate["quad"])
        else:
            card_image = image.crop((x, y, x + w, y + h))
        card_gray = gray_of(card_image)
        card_w, card_h = card_image.size
        title = card_gray[
            int(0.03 * card_h):max(
                int(0.03 * card_h) + 1, int(0.16 * card_h)),
            int(0.03 * card_w):max(
                int(0.03 * card_w) + 1, int(0.90 * card_w))]
        footer = card_gray[
            int(0.85 * card_h):max(
                int(0.85 * card_h) + 1, int(0.99 * card_h)),
            :max(1, int(0.60 * card_w))]
        sharpness = box_sharpness(
            card_gray, (0, 0, card_w, card_h))
        title_contrast = float(np.percentile(title, 90)
                               - np.percentile(title, 10))
        footer_contrast = float(np.percentile(footer, 90)
                                - np.percentile(footer, 10))
        title_glare = float((title > 250).mean())
        footer_glare = float((footer > 250).mean())
        edge_x = max(2, int(0.01 * image.width))
        edge_y = max(2, int(0.01 * image.height))
        if candidate.get("quad"):
            quad = np.asarray(candidate["quad"])
            clipped = (quad[:, 0].min() <= edge_x
                       or quad[:, 1].min() <= edge_y
                       or quad[:, 0].max() >= image.width - edge_x
                       or quad[:, 1].max() >= image.height - edge_y)
        else:
            clipped = (x <= edge_x or y <= edge_y
                       or x + w >= image.width - edge_x
                       or y + h >= image.height - edge_y)
        warnings = []
        if clipped:
            warnings.append("touches frame edge")
        if sharpness < AUTO_SHARP_FLOOR:
            warnings.append("too blurry")
        if title_contrast < 35:
            warnings.append("title has low contrast")
        if footer_contrast < 35:
            warnings.append("footer has low contrast")
        if title_glare > 0.55:
            warnings.append("title glare")
        if footer_glare > 0.55:
            warnings.append("footer glare")
        eligible = not clipped and sharpness >= AUTO_SHARP_FLOOR
        assessed.append({
            **candidate,
            "number": number,
            "eligible": eligible,
            "status": "ready" if eligible else warnings[0],
            "warnings": warnings,
            "sharpness": round(sharpness, 2),
            "title_contrast": round(title_contrast, 1),
            "footer_contrast": round(footer_contrast, 1),
            "title_glare": round(title_glare, 3),
            "footer_glare": round(footer_glare, 3),
            "signature": _scene_signature(card_image),
        })
        if keep_images:
            kept.append(card_image)

    extra = {"_images": kept} if keep_images else {}
    return {
        "ok": True,
        "frame": {"width": image.width, "height": image.height},
        "candidates": assessed,
        **extra,
        "timings": {
            "prepare_ms": int((prepared - started) * 1000),
            "detect_ms": int((detected - prepared) * 1000),
            "total_ms": int((time.time() - started) * 1000),
        },
    }


# Identity cache for the live scanner: artwork signature -> finished result.
# A card that stays on the table is answered from here in microseconds, so only
# genuinely new cards pay for OCR. Signatures are position-free; similarity
# >= 0.97 on the 12x8 art grid (cross-card max measured ~0.5).
_IDENTITY_CACHE = deque(maxlen=64)
_IDENTITY_SIM = 0.97
# Artwork is not printing identity: reprints share art and differ only in the
# footer. A cached answer is therefore reused only for a card that has stayed
# in continuous view since it was proven — seen eligible in the previous frame
# (within _IDENTITY_GAP_S) at about the same place. A frame without it, a
# blurred/clipped view of it, or a jump across the frame ends the entry, so a
# same-art replacement is always re-proven from its own title + footer.
#
# Even continuity cannot see a card swapped for a same-art reprint between two
# frames at the same spot. So only answers the TITLE alone proves are cached
# (the title has one physical printing, or one printed-title variant): for
# those the art match only saves re-reading a title that has one answer. A
# card whose printing needed its footer is re-read every time.
# Scoped per camera session (X-Scan-Session), never shared across scanners.
_IDENTITY_GAP_S = float(os.environ.get("CARDSCAN_IDENTITY_GAP_S", "2.5"))
_IDENTITY_MOVE = 0.15   # max centre move between frames, fraction of diagonal
_TITLE_PROVEN = ("unique physical printing", "unique printed title")
_SESSION = {"id": None}


def _box_centre(box):
    x, y, w, h = box
    return x + w / 2, y + h / 2


def _set_identity_session(session):
    """A different camera session (or none) starts with an empty cache."""
    session = session or None
    if session != _SESSION["id"] or session is None:
        _IDENTITY_CACHE.clear()
    _SESSION["id"] = session


def _refresh_identity_cache(cards, frame, now):
    """Keep only entries whose card is still plainly, unambiguously in view.

    One-to-one: an entry follows exactly one candidate and a candidate carries
    at most one entry. Two same-art candidates near one entry (or two entries
    near one candidate) are ambiguous, and ambiguity drops the entry.
    """
    if not _IDENTITY_CACHE:
        return
    fw = (frame or {}).get("width") or 1
    fh = (frame or {}).get("height") or 1
    diag = (fw * fw + fh * fh) ** 0.5
    near = {}
    for ei, entry in enumerate(_IDENTITY_CACHE):
        if now - entry.get("seen", 0) > _IDENTITY_GAP_S:
            continue
        ex, ey = _box_centre(entry["box"])
        near[ei] = []
        for ci, cand in enumerate(cards):
            if not cand.get("box") or _signature_similarity(
                    cand.get("signature"), entry["signature"]) < _IDENTITY_SIM:
                continue
            cx, cy = _box_centre(cand["box"])
            if ((cx - ex) ** 2 + (cy - ey) ** 2) ** 0.5 <= _IDENTITY_MOVE * diag:
                near[ei].append(ci)
    claims = {}
    for ei, cis in near.items():
        for ci in cis:
            claims[ci] = claims.get(ci, 0) + 1
    keep = []
    for ei, cis in near.items():
        if len(cis) != 1 or claims[cis[0]] != 1:
            continue
        cand = cards[cis[0]]
        if not cand.get("eligible"):
            continue
        entry = _IDENTITY_CACHE[ei]
        entry["box"], entry["seen"] = cand["box"], now
        keep.append(entry)
    _IDENTITY_CACHE.clear()
    _IDENTITY_CACHE.extend(keep)


def _signature_similarity(a, b):
    if not a or not b or len(a) != len(b):
        return -1.0
    va = np.asarray(a, dtype=np.float32)
    vb = np.asarray(b, dtype=np.float32)
    na, nb = float(np.linalg.norm(va)), float(np.linalg.norm(vb))
    if na <= 0 or nb <= 0:
        return -1.0
    return float(va @ vb) / (na * nb)


def _cached_identity(signature, box=None):
    for entry in reversed(_IDENTITY_CACHE):
        if _signature_similarity(signature, entry["signature"]) < _IDENTITY_SIM:
            continue
        if box is not None and tuple(entry["box"]) != tuple(box):
            continue   # refreshed this frame onto a different candidate
        return entry["result"]
    return None


def _client_gone(sock):
    """True when the peer has closed its end (non-blocking peek sees EOF)."""
    import socket
    try:
        sock.setblocking(False)
        try:
            return sock.recv(1, socket.MSG_PEEK) == b""
        except (BlockingIOError, InterruptedError):
            return False
        finally:
            sock.setblocking(True)
    except OSError:
        return True


_DEBUG_DIR = os.environ.get("CARDSCAN_DEBUG_DIR", "").strip()


def _debug_log_frame(raw, result):
    """Testing aid (CARDSCAN_DEBUG_DIR set): log one line per scan and keep
    the uploaded frame + full JSON result so misses can be reviewed and
    replayed. Off by default; never blocks or fails the scan."""
    try:
        t = result.get("timings") or {}
        found = []
        for r in result.get("results") or []:
            c = r.get("card") or {}
            found.append(f"{c.get('name') or r.get('title') or '?'}"
                         f"[{c.get('set', '?')} {c.get('num') or c.get('number') or '?'}]"
                         f"{'' if r.get('ok') else ' FAIL'}{' cached' if r.get('cached') else ''}")
        n = len(result.get("candidates") or [])
        stamp = time.strftime("%Y%m%d-%H%M%S") + f"-{int(time.time() * 1000) % 1000:03d}"
        print(f"[scan] {stamp} {result.get('request_ms')}ms detect={t.get('detect_ms')} "
              f"read={t.get('read_ms')} cards={n} -> {'; '.join(found) or 'none'}"
              f"{' via ' + result['client'] if result.get('client') else ''}"
              f"{' ERR ' + str(result.get('error')) if not result.get('ok') else ''}", flush=True)
        if _DEBUG_DIR:
            os.makedirs(_DEBUG_DIR, exist_ok=True)
            with open(os.path.join(_DEBUG_DIR, f"{stamp}.jpg"), "wb") as fh:
                fh.write(raw)
            with open(os.path.join(_DEBUG_DIR, f"{stamp}.json"), "w") as fh:
                json.dump(result, fh, default=str, indent=1)
    except Exception as exc:  # debugging must never break scanning
        print(f"[scan] debug log failed: {exc}", flush=True)


def scan_frame(raw, max_cards=8, session=None):
    """One request: detect every card, warp from the same decoded frame, read.

    Replaces detect -> client crop -> base64 upload -> decode -> read: the
    server already holds the full-resolution pixels, so the second round trip,
    the JPEG re-encode and the second decode were pure overhead.
    """
    started = time.time()
    detection = detect_uploaded_scene(raw, keep_images=True)
    images = detection.pop("_images", [])
    detected = time.time()
    cards = detection.get("candidates") or []
    _set_identity_session(session)
    _refresh_identity_cache(cards, detection.get("frame"), detected)
    todo, numbers, cached = [], [], {}
    for cand, card_image in zip(cards, images):
        if not cand.get("eligible") or card_image is None:
            continue
        hit = _cached_identity(cand.get("signature"), cand.get("box"))
        if hit is not None:
            cached[cand["number"]] = dict(hit, scene_number=cand["number"], cached=True)
            continue
        if len(todo) < max_cards:
            todo.append(card_image)
            numbers.append(cand["number"])
    batch = (_scan_prepared_scene(todo, numbers, detected)
             if todo else {"ok": True, "results": [], "timings": {}})
    by_number = {r.get("scene_number"): r for r in batch.get("results") or []}
    for cand in cards:
        result = by_number.get(cand["number"])
        if (result and result.get("ok") and session
                and (result.get("footer_ocr") or {}).get("resolved_by") in _TITLE_PROVEN):
            _IDENTITY_CACHE.append({"signature": cand.get("signature"),
                                    "box": cand.get("box"), "seen": detected,
                                    "result": {k: result.get(k) for k in (
                                        "ok", "card", "identified", "title",
                                        "footer_ocr", "printing_exact")}})
    results = list(by_number.values()) + list(cached.values())
    return {
        "ok": True,
        "frame": detection.get("frame"),
        "candidates": cards,
        "results": results,
        "timings": {
            "detect_ms": int((detected - started) * 1000),
            "read_ms": int((time.time() - detected) * 1000),
            "total_ms": int((time.time() - started) * 1000),
            "read_cards": len(todo),
            "cached_cards": len(cached),
            **{f"batch_{k}": v for k, v in (batch.get("timings") or {}).items()},
        },
    }


def _recognize_scene_strips(strips):
    """Run the recognition-only API with its documented OpenCV BGR input.

    Pillow crops are RGB. Unlike passing a PIL image through RapidOCR's public
    loader, direct text_rec calls do NOT convert channels automatically.
    """
    if not strips:
        return (), ()
    bgr = [cv2.cvtColor(strip, cv2.COLOR_RGB2BGR) for strip in strips]
    with _OCR_ENGINE_LOCK:
        recognized = _OCR_ENGINE.text_rec(TextRecInput(img=bgr))
    return recognized.txts, recognized.scores


def _batch_scene_titles(images):
    """Recognize title variants for all scene cards in batched ONNX calls."""
    if not images or _OCR_ENGINE is None or TextRecInput is None:
        return [(None, 0.0, None, 0)] * len(images)
    # Accurate border geometry permits single-line crops. Broad title+art
    # windows shrink the actual lettering when the recognizer resizes to 48px.
    variants = (
        (0.030, 0.82, 0.025, 0.100, 96),
        (0.040, 0.80, 0.055, 0.120, 96),
    )
    # Fast path: one title window per card. The second window joins the
    # tight retry batch below, so only cards the first read missed pay for it.
    first_pass = variants[:1] if os.environ.get("CARDSCAN_TITLE_FAST", "0") == "1" else variants
    strips, owners = [], []
    for owner, image in enumerate(images):
        for x0, x1, y0, y1, target_h in first_pass:
            strip = image.crop((int(image.width * x0), int(image.height * y0),
                                int(image.width * x1), int(image.height * y1)))
            if strip.width < 8 or strip.height < 4:
                continue
            strip = ImageOps.autocontrast(strip.convert("RGB"))
            target_w = max(64, round(strip.width * target_h / strip.height))
            strip = strip.resize((target_w, target_h), LANCZOS)
            strips.append(np.asarray(strip))
            owners.append(owner)
    texts, confidences = _recognize_scene_strips(strips)
    results = [[] for _ in images]
    for owner, raw, confidence in zip(owners, texts, confidences):
        if not raw or float(confidence) < 0.60:
            continue
        name, score = find_card_by_ocr(raw)
        if name:
            results[owner].append((score, float(confidence), name, raw, 0))

    # The tight strip is essential for some long titles but would make every
    # initial batch wider. Pay for it only for unresolved owners, in one batch.
    tight_strips, tight_owners = [], []
    for owner, candidates in enumerate(results):
        # A short exact-looking read (for example "Sentinel") can be a
        # truncated prefix of the actual title. Give those a tight read too.
        if candidates and max(len(norm_name(candidate[2]))
                              for candidate in candidates) >= 12:
            continue
        image = images[owner]
        extra = tuple((x0, x1, y0, y1) for x0, x1, y0, y1, _h in variants[len(first_pass):])
        for x0, x1, y0, y1 in extra + (
                (0.045, 0.80, 0.045, 0.140),
                (0.050, 0.80, 0.090, 0.170),  # full-art title/subtitle layouts
                (0.010, 0.95, 0.000, 0.090)):
            strip = image.crop((int(image.width * x0), int(image.height * y0),
                                int(image.width * x1), int(image.height * y1)))
            if strip.width < 8 or strip.height < 4:
                continue
            strip = ImageOps.autocontrast(strip.convert("RGB"))
            target_h = int(os.environ.get("CARDSCAN_TIGHT_H", "128"))
            strip = strip.resize((
                max(64, round(strip.width * target_h / strip.height)),
                target_h), LANCZOS)
            tight_strips.append(np.asarray(strip))
            tight_owners.append(owner)
    if tight_strips:
        texts, confidences = _recognize_scene_strips(tight_strips)
        for owner, raw, confidence in zip(tight_owners, texts, confidences):
            if not raw or float(confidence) < 0.60:
                continue
            name, score = find_card_by_ocr(raw)
            if name:
                results[owner].append(
                    (score, float(confidence), name, raw, 0))

    # A contour merged with a nearby hand/card can produce a portrait canvas
    # whose actual card is sideways. Retry only unresolved owners at right
    # angles, still in one recognition batch.
    retry_strips, retry_meta = [], []
    for owner, candidates in enumerate(results):
        if candidates or os.environ.get("CARDSCAN_TITLE_ROTATE", "1") != "1":
            continue
        for angle in (90, -90, 180):
            rotated = images[owner].rotate(angle, expand=True)
            strip = rotated.crop((
                int(rotated.width * 0.01), 0,
                int(rotated.width * 0.95), int(rotated.height * 0.12)))
            if strip.width < 8 or strip.height < 4:
                continue
            strip = ImageOps.autocontrast(strip.convert("RGB"))
            target_h = 160
            strip = strip.resize((
                max(64, round(strip.width * target_h / strip.height)),
                target_h), LANCZOS)
            retry_strips.append(np.asarray(strip))
            retry_meta.append((owner, angle))
    if retry_strips:
        texts, confidences = _recognize_scene_strips(retry_strips)
        for (owner, angle), raw, confidence in zip(retry_meta, texts, confidences):
            if not raw or float(confidence) < 0.60:
                continue
            name, score = find_card_by_ocr(raw)
            if name:
                results[owner].append(
                    (score, float(confidence), name, raw, angle))

    output = []
    for candidates in results:
        if not candidates:
            output.append((None, 0.0, None, 0))
            continue
        score, _confidence, name, raw, angle = max(candidates)
        output.append((name, score, raw, angle))
    return output


# Width of the lower-left footer sweep. 0.22 cut "DFT*EN" to "DFT" and split
# "C 0050" on 625 px wide DFT cards; 0.30 still stops before the artist name.
FOOTER_SWEEP_X1 = float(os.environ.get("CARDSCAN_FOOTER_X1", "0.22"))
# Fallback for cards the normal sweep missed: a wider strip on the rows where
# DFT-era collector/set lines sit. Only unresolved cards pay for it, and a
# card the narrow sweep already resolves is never read differently.
# 0.82/0.835: a loose enclosing-border quad (card on a dark mat, sleeve edge)
# lifts the collector line to ~82% of the box, where the 0.22 sweep cuts the
# last digit of FRA's 4-digit numbers ("U 029" for U 0298). Measured on live
# FRA frames: x=0.30 at 0.82 read "0298" 8/8 times.
WIDE_FOOTER_ROWS = tuple(float(v) for v in os.environ.get(
    "CARDSCAN_WIDE_ROWS", "0.85,0.865,0.82,0.835").split(",") if v)
WIDE_FOOTER_X1 = float(os.environ.get("CARDSCAN_WIDE_X1", "0.30"))


def _batch_scene_printings(images, titles):
    """Resolve unique titles and batch collector strips for ambiguous cards."""
    hints = [None] * len(images)
    evidence = [{} for _ in images]
    unresolved = []
    for index, (_image, (name, _score, raw_title, _rotation)) in enumerate(
            zip(images, titles)):
        if not name:
            continue
        card = identify_unique_title_printing(name)
        resolved_by = "unique physical printing"
        if card is None:
            card = identify_unique_ocr_printing(raw_title, name)
            resolved_by = "unique printed title"
        if card is not None:
            hints[index] = card
            evidence[index] = {
                "collector": [], "set": [],
                "set_code": card.get("set"),
                "collector_number": normalize_collector(card.get("num")),
                "resolved_by": resolved_by,
            }
        else:
            unresolved.append(index)
    if not unresolved:
        return hints, evidence

    # These windows cover early scene padding plus modern and legacy footer
    # positions. Recognition batches six strips per ONNX invocation.
    # Uniform narrow strips sweep the lower card instead of assuming one
    # frame's footer percentage. Their equal widths batch efficiently and
    # isolate the collector digits from artist/copyright text.
    #
    # Staged: the modern-frame footer rows (0.88-0.94) resolve most cards, so
    # they run first; only owners still unresolved pay for the upper sweep.
    # (Measured: shrinking strips to the model's 48 px loses collector digits;
    # the 160 px upscale + LANCZOS is load-bearing.)
    stages = tuple(
        tuple(float(v) for v in stage.split(","))
        for stage in os.environ.get(
            "CARDSCAN_FOOTER_STAGES",
            "0.90,0.92;0.88,0.94,0.86;0.76,0.78,0.80,0.82,0.84").split(";"))
    raws = [[] for _ in images]
    held = defaultdict(list)    # owner -> validated old-frame numbers
    pending = list(unresolved)
    stages = (stages[:1] + ((("wide",) + WIDE_FOOTER_ROWS),) + stages[1:]) if WIDE_FOOTER_ROWS else stages
    for stage_index, stage in enumerate(stages):
        if not pending:
            break
        x1 = FOOTER_SWEEP_X1
        if stage and stage[0] == "wide":
            stage, x1 = stage[1:], WIDE_FOOTER_X1
        pending = [o for o in pending if not evidence[o].get("choices")]
        if not pending:
            break
        if stage_index == 1:
            # Retro-frame numbers sit on the copyright line; that single
            # batched pass resolves far more than the upper modern sweep, so
            # try it first and only sweep upward for what is still unknown.
            _retro_footer_pass(images, titles, pending, raws, hints, evidence, held)
            # A retro choice is settled too: no later sweep may replace it
            # (review R1-B1).
            pending = [o for o in pending if hints[o] is None
                       and not evidence[o].get("choices")]
            if not pending:
                break
        strips, owners = [], []
        for owner in pending:
            image = images[owner]
            for y0 in stage:
                strip = image.crop((0, int(image.height * y0),
                                    int(image.width * x1),
                                    int(image.height * min(0.99, y0 + 0.025))))
                if strip.width < 8 or strip.height < 4:
                    continue
                strip = ImageOps.autocontrast(strip.convert("RGB"))
                target_h = 160
                target_w = max(64, round(strip.width * target_h / strip.height))
                strip = strip.resize((target_w, target_h), LANCZOS)
                strips.append(np.asarray(strip))
                owners.append(owner)
        texts, confidences = _recognize_scene_strips(strips)
        for owner, raw, confidence in zip(owners, texts, confidences):
            if raw and float(confidence) >= 0.45:
                raws[owner].append(raw)
        still = []
        for owner in pending:
            name = titles[owner][0]
            numbers = _footer_numbers(raws[owner])
            codes = _footer_codes(raws[owner])
            group = _resolve_footer_group(norm_name(name), codes, numbers)
            kept = {k: evidence[owner][k] for k in ("retro_extra", "retro_held")
                    if evidence[owner].get(k)}
            evidence[owner] = {"collector": raws[owner], "set": [], **kept}
            # Validated retro numbers stay constraints for every later sweep.
            if group and held[owner] and _strong_conflict(
                    norm_name(name), group[0], raws[owner], held[owner]):
                group = None
            if group and len(group) > 1:
                evidence[owner]["choices"] = _choice_evidence(group, name)
                continue   # settled: only the user can split a footer twin
            printing = group[0] if group else None
            if printing is not None:
                card = _printing_face(printing, name)
                hints[owner] = card
                evidence[owner].update({
                    "set_code": card.get("set"),
                    "collector_number": normalize_collector(card.get("num")),
                    "resolved_by": "title+set+collector",
                })
            else:
                still.append(owner)
        pending = still
    pending = [o for o in pending if not evidence[o].get("choices")]
    if pending and len(stages) < 2:
        _retro_footer_pass(images, titles, pending, raws, hints, evidence, held)
    return hints, evidence


# Retro / old-border frames (MH2 "retro frame", DMR, BRO retro artifacts, ...)
# print the collector number at the RIGHT end of the copyright line
# ("TM & (c) 2021 Wizards of the Coast 408"), about 86% down the card, not in
# the bottom-left corner the modern-frame sweep reads. Runs only for cards the
# modern sweep could not resolve, so modern cards pay nothing.
# 2003-2010 frames end the copyright line with 'N/T' ('... Coast LLC
# 50/249'); on a loose (padded) outline that line sits at 0.865-0.88, below
# the retro-border rows. Same batch, one more pair of strips.
RETRO_FOOTER_ROWS = tuple(float(v) for v in os.environ.get(
    "CARDSCAN_RETRO_ROWS", "0.855,0.845,0.865,0.875").split(","))


def _looks_like_copyright(raw):
    return bool(re.search(r"wizard|coast|\b(19|20)\d\d\b|©|tm\s*&", raw, re.I))


def retro_line_number(raw):
    """Collector number at the right end of an old-frame copyright line.

    'N/T' -> N (never the set total T). A bare trailing number counts only on
    a line that looks like the copyright line and is not a (c) year. A clean
    'N/T' on its own needs a plausible set total (T >= 40, N <= T), so a
    power/toughness box ('4/3') never counts."""
    text = str(raw or "").strip()
    nt = re.search(r"(?<![\d/])(\d{1,4}[a-z]?)\s*/\s*(\d{2,4})\s*$", text, re.I)
    if nt and re.fullmatch(r"(19|20)\d\d", nt.group(1)):
        return None   # '(c) 2003/2010' is a year range, never a collector number
    if _looks_like_copyright(text):
        if nt:
            n = int(re.sub(r"[a-z]", "", nt.group(1), flags=re.I))
            return nt.group(1).lower() if n <= int(nt.group(2)) * 2 + 50 else None
        tail = re.findall(r"(\d{1,4}[a-z]?)\s*$", text)
        if tail and not re.fullmatch(r"(19|20)\d\d", tail[0]):
            return tail[0]
        return None
    nt = re.search(r"(?<![\d/])(\d{1,3})\s*/\s*(\d{2,3})\s*$", text)
    if nt and int(nt.group(2)) >= 40 and 1 <= int(nt.group(1)) <= int(nt.group(2)):
        return str(int(nt.group(1)))
    return None
RETRO_LEGACY_ROWS = 2   # the first rows: the pre-2026-10 retro geometry


def _retro_total(raw):
    m = re.search(r"(?<![\d/])\d{1,4}[a-z]?\s*/\s*(\d{2,4})\s*$", str(raw or "").strip(), re.I)
    return int(m.group(1)) if m else 0


RETRO_X0 = float(os.environ.get("CARDSCAN_RETRO_X0", "0.35"))
RETRO_H = int(os.environ.get("CARDSCAN_RETRO_H", "160"))  # 64 px loses digits


def _retro_footer_pass(images, titles, pending, raws, hints, evidence, held=None):
    """held: owner -> validated old-frame collector numbers. They stay strong
    evidence for every later sweep (review R2-NEW-B1)."""
    held = held if held is not None else defaultdict(list)
    strips, owners, rows = [], [], []
    for owner in pending:
        image = images[owner]
        for row, y0 in enumerate(RETRO_FOOTER_ROWS):
            strip = image.crop((int(image.width * RETRO_X0), int(image.height * y0),
                                int(image.width * 0.95),
                                int(image.height * min(0.99, y0 + 0.025))))
            if strip.width < 8 or strip.height < 4:
                continue
            strip = ImageOps.autocontrast(strip.convert("RGB"))
            strip = strip.resize((max(64, round(strip.width * RETRO_H / strip.height)), RETRO_H), LANCZOS)
            strips.append(np.asarray(strip))
            owners.append(owner)
            rows.append(row)
    texts, confidences = _recognize_scene_strips(strips)
    retro = {owner: {} for owner in pending}
    extra = {owner: [] for owner in pending}
    for owner, row, raw, confidence in zip(owners, rows, texts, confidences):
        if raw and float(confidence) >= 0.6:
            # Only the trailing number is the collector number; the year in
            # "(c) 2021" must not be read as one.
            number = retro_line_number(raw)
            if number:
                number = normalize_collector(number)   # '050/249' -> 50
                retro[owner][number] = max(retro[owner].get(number, 0), _retro_total(raw))
                if number not in held[owner]:
                    held[owner].append(number)
            # Only the legacy rows' text joins the general footer evidence;
            # the added old-frame rows count solely through retro_line_number
            # (review R1-B3: '7/5' P/T reads proved Grief H2R #7 later).
            if row < RETRO_LEGACY_ROWS:
                raws[owner].append(raw)
            else:
                extra[owner].append(raw)
    for owner in pending:
        name = titles[owner][0]
        evidence[owner] = {"collector": raws[owner], "set": []}
        if extra[owner]:
            evidence[owner]["retro_extra"] = extra[owner]
        if held[owner]:
            evidence[owner]["retro_held"] = list(held[owner])
        numbers = list(retro[owner])
        if not numbers:
            continue
        group = _resolve_footer_group(norm_name(name), set(), numbers)
        # 'N/T': the printing's set must actually run to #T, using the total
        # read with THAT number (review R1-B5, R2-NEW-S2).
        if group:
            total = retro[owner].get(_phys(group[0])[1], 0)
            if total and SET_MAX.get(_phys(group[0])[0], 0) < total:
                group = None
        if group and _strong_conflict(norm_name(name), group[0], raws[owner],
                                      held[owner]):
            group = None
        if group and len(group) > 1:
            evidence[owner]["choices"] = _choice_evidence(group, name)
            continue
        printing = group[0] if group else None
        if printing is None:
            continue
        card = _printing_face(printing, name)
        hints[owner] = card
        evidence[owner].update({
            "set_code": card.get("set"),
            "collector_number": normalize_collector(card.get("num")),
            "resolved_by": "title+collector (retro frame)",
        })


def scan_scene_batch(payload):
    """Decode frozen browser ROIs, batch their titles, then resolve printings."""
    started = time.time()
    debug_path = os.environ.pop("CARDSCAN_DEBUG_BATCH_PATH", None)
    if debug_path:
        # Opt-in one-shot local diagnostic capture; disabled in normal launches.
        try:
            with open(debug_path + ".tmp", "w", encoding="utf-8") as debug_file:
                json.dump(payload, debug_file)
            os.replace(debug_path + ".tmp", debug_path)
        except OSError as exc:
            log(f"Diagnostic capture failed: {exc}")
    encoded_cards = payload.get("cards") or []
    if not (1 <= len(encoded_cards) <= 8):
        return {"ok": False, "error": "scene batch requires 1-8 cards"}
    prepared, numbers = [], []
    for item in encoded_cards:
        encoded = str(item.get("image") or "")
        if len(encoded) > 35 * 1024 * 1024:
            raise ValueError("scene card image is too large")
        raw = base64.b64decode(encoded, validate=True)
        image = Image.open(io.BytesIO(raw))
        if image.width * image.height > MAX_IMAGE_PIXELS:
            raise ValueError("scene card exceeds 50 megapixels")
        image.load()
        quad = item.get("quad")
        if quad:
            points = np.asarray(quad, dtype=np.float32).reshape(4, 2)
            if (points[:, 0].min() < 0 or points[:, 1].min() < 0
                    or points[:, 0].max() >= image.width
                    or points[:, 1].max() >= image.height):
                raise ValueError("invalid scene card quadrilateral")
            image = _warp_card_quad(image, points)
        else:
            box = tuple(map(int, item.get("box") or ()))
            if len(box) != 4:
                raise ValueError("scene card box missing")
            x, y, w, h = box
            if (x < 0 or y < 0 or w < 40 or h < 60
                    or x + w > image.width or y + h > image.height):
                raise ValueError("invalid scene card box")
            image = image.crop((x, y, x + w, y + h))
        prepared.append(image.convert("RGB"))
        numbers.append(int(item.get("number") or len(numbers) + 1))
    return _scan_prepared_scene(prepared, numbers, started)


def _scan_prepared_scene(prepared, numbers, started):
    """Batch titles + footers for already-upright card images."""
    decoded = time.time()
    titles = _batch_scene_titles(prepared)
    for index, (_name, _score, _raw, rotation) in enumerate(titles):
        if rotation:
            prepared[index] = prepared[index].rotate(rotation, expand=True)
    titled = time.time()
    printing_hints, printing_evidence = _batch_scene_printings(
        prepared, titles)
    printed = time.time()
    results = []
    for number, image, (name, score, raw_title, _rotation), printing, evidence in zip(
            numbers, prepared, titles, printing_hints, printing_evidence):
        if not name:
            results.append({
                "ok": False, "retry": True,
                "error": "no confident card title", "scene_number": number,
                "timings": {"total_ms": 0},
            })
            continue
        result = scan_image(
            image, source="scene-batch",
            box_hint=(0, 0, image.width, image.height),
            title_hint=name, title_text=raw_title, title_score=score,
            printing_hint=printing, printing_evidence=evidence,
            # A compact batch sweep handles the common footer positions. If it
            # remains unresolved, run the broader staged footer sequence for
            # only that card rather than penalizing all five cards up front.
            # CARDSCAN_SCENE_FALLBACK=0 (live/sidecar): return "unresolved" at
            # once and let the next auto pass retry, instead of spending 0.5-2 s
            # on the per-card staged sweep inside a sub-second budget.
            # A choice, or validated old-frame numbers the batch could not
            # reconcile, settles the card: the per-card fallback would read
            # without those constraints (review R3-B1.2) and could pick.
            printing_checked=(printing is not None
                              or bool((evidence or {}).get("choices"))
                              or bool((evidence or {}).get("retro_held"))
                              or os.environ.get("CARDSCAN_SCENE_FALLBACK", "1") == "0"))
        result["scene_number"] = number
        results.append(result)
    return {
        "ok": True,
        "results": results,
        "matched": sum(bool(result.get("ok")) for result in results),
        "attempted": len(results),
        "timings": {
            "decode_ms": int((decoded - started) * 1000),
            "title_batch_ms": int((titled - decoded) * 1000),
            "footer_batch_ms": int((printed - titled) * 1000),
            "publish_ms": int((time.time() - printed) * 1000),
            "total_ms": int((time.time() - started) * 1000),
        },
    }


def record_named(name, history_id=None):
    """Manual names cannot prove a physical printing or authoritative art."""
    return {"ok": False,
            "error": "exact printing requires a camera scan"}

# -------------------------------------------------------------- auto mode
AUTO_SHARP_FLOOR = 30.0      # 4K title OCR validated at sharpness 35.9
AUTO_MIN_INTERVAL = 0.30     # fast private retry; visual gate blocks duplicates

def auto_loop(camera):
    """Hands-free capture: when the card has settled and its fingerprint
    differs from the last auto-captured one, run a scan and add it."""
    last_fire = 0.0
    last_fp_check = 0.0
    absent_since = None
    while True:
        time.sleep(0.05)
        if not STATE["auto"]:
            set_auto_status("off")
            continue
        now = time.time()
        st = camera.status
        if not st["present"]:
            set_auto_status("waiting for card")
            absent_since = absent_since or now
            if now - absent_since >= 0.15:
                # Removing a card rearms auto mode, including for a later
                # re-scan of the same physical card.
                STATE["last_auto_fp"] = None
            continue
        absent_since = None
        # Require focus, box geometry, and visual content to stay stable.
        # Sharpness alone can remain high while a card is being slid into the
        # holder, which previously allowed a crisp partial box to auto-scan.
        scores = camera.recent_scores(seconds=0.6)
        samples = scores[-2:]
        settled = (len(samples) == 2
                   and all(s[1] and s[2] >= AUTO_SHARP_FLOOR
                           and s[3] is not None for s in samples))
        if settled:
            ref_box, ref_fp = samples[-1][1], samples[-1][3]
            rx, ry, rw, rh = ref_box
            for _, box, _, candidate_fp in samples[:-1]:
                bx, by, bw, bh = box
                geometry_stable = (
                    abs(bx - rx) <= 0.035 * rw
                    and abs(by - ry) <= 0.035 * rh
                    and abs(bw - rw) <= 0.035 * rw
                    and abs(bh - rh) <= 0.035 * rh)
                if not geometry_stable or fp_sim(candidate_fp, ref_fp) < 0.90:
                    settled = False
                    break
        if not settled:
            set_auto_status("settling")
            continue
        if now - last_fp_check < 0.10:
            continue
        last_fp_check = now
        fpv = st.get("fp")
        if fpv is None:
            set_auto_status("analyzing")
            continue  # scorer has not fingerprinted this card yet
        last = STATE["last_auto_fp"]
        similarity = fp_sim(fpv, last) if last is not None else None
        if similarity is not None and similarity >= AUTO_SAME_SIM:
            set_auto_status("same card", similarity)
            continue
        if now - last_fire < AUTO_MIN_INTERVAL:
            set_auto_status("cooldown", similarity)
            continue
        last_fire = now
        set_auto_status("scanning", similarity)
        log("auto: firing capture")
        res = run_scan(camera, manual=False)
        if res.get("ok") and res.get("identified"):
            # run_scan already recorded the identified scan in history.
            STATE["last_auto_fp"] = fpv
            set_auto_status("same card", 1.0)
        elif res.get("retry"):
            set_auto_status("retrying", similarity)
        else:
            set_auto_status("scan failed", similarity)

# ---------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "CardScan/1.0"
    protocol_version = "HTTP/1.1"
    cam = None
    oracle_ready = False

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8",
              headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(
            obj, ensure_ascii=False, separators=(",", ":")))

    def do_OPTIONS(self):
        # The UI and API are intentionally same-origin. Do not grant arbitrary
        # websites access to a camera/history service bound to localhost.
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _cross_site_request(self):
        origin = self.headers.get("Origin")
        fetch_site = self.headers.get("Sec-Fetch-Site", "").lower()
        if fetch_site == "cross-site":
            return True
        if not origin:
            return False  # command-line/local API clients do not send Origin
        try:
            return urllib.parse.urlparse(origin).netloc.lower() != \
                self.headers.get("Host", "").lower()
        except ValueError:
            return True

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/":
            with open(os.path.join(APP_DIR, "index.html"), "rb") as f:
                self._send(200, f.read(), "text/html; charset=utf-8",
                           {"Cache-Control": "no-store"})
        elif path == "/api/health":
            self._json({"ok": _OCR_ENGINE is not None,
                        "ocr_backend": _OCR_BACKEND,
                        "physical_printings": len(PRINTINGS)},
                       200 if _OCR_ENGINE is not None else 503)
        elif path == "/stream":
            self._mjpeg()
        elif path == "/api/state":
            cam = self.cam
            with STATE["lock"]:
                last = STATE["last"]
            age_ms = None
            if cam:
                with cam.lock:
                    if cam.ring:
                        age_ms = int((time.time() - cam.ring[-1][0]) * 1000)
            st = cam.status if cam else {}
            with STATE["lock"]:
                browser_frame_at = STATE["browser_last_frame_at"]
            browser_frame_age_ms = (
                int((time.time() - browser_frame_at) * 1000)
                if browser_frame_at is not None else None)
            self._json({
                "camera": bool(cam and cam.alive and cam.proc.poll() is None),
                "browser_camera": True,
                "browser_frame_age_ms": browser_frame_age_ms,
                "fps": round(cam.fps, 1) if cam else 0,
                "score_hz": len(cam.recent_scores(1.0)) if cam else 0,
                "age_ms": age_ms,
                "present": bool(st.get("present")),
                "box": st.get("box"),
                "sharp": round(st.get("sharp") or 0, 2),
                "peak": round(st.get("peak") or 0, 2),
                "auto": STATE["auto"],
                "auto_status": STATE["auto_status"],
                "auto_similarity": STATE["auto_similarity"],
                "oracle_cards": len(ORACLE),
                "physical_printings": len(PRINTINGS),
                "ocr_backend": _OCR_BACKEND,
                "scan_deadline_ms": round(SCAN_DEADLINE_S * 1000),
                "history": HISTORY.count(),
                "image_upload": True,
                "last": last,
                "last_attempt": STATE["last_attempt"],
                "last_batch": STATE["last_batch"],
            })
        elif path == "/api/browser-frame":
            with STATE["lock"]:
                frame = STATE["browser_last_frame"]
            if frame:
                self._send(200, frame, "image/jpeg", {"Cache-Control": "no-store"})
            else:
                self._json({"error": "no browser frame received"}, 404)
        elif path == "/api/scene-card-frame":
            with STATE["lock"]:
                frame = STATE["browser_last_scene_frame"]
            if frame:
                self._send(200, frame, "image/jpeg", {"Cache-Control": "no-store"})
            else:
                self._json({"error": "no scene card crop received"}, 404)
        elif path.startswith("/api/card-image/"):
            self._card_image(path)
        elif path == "/api/history":
            self._json({"entries": HISTORY.list()})
        elif path == "/api/history/export":
            self._export_history()
        elif path.startswith("/media/"):
            self._static(path)
        else:
            self._json({"error": "not found"}, 404)

    def do_POST(self):
        if self._cross_site_request():
            self._json({"ok": False, "error": "cross-site request denied"}, 403)
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        try:
            length = int(self.headers.get("Content-Length", 0))
        except (TypeError, ValueError):
            self._json({"ok": False, "error": "invalid content length"}, 400)
            return
        if length < 0:
            self._json({"ok": False, "error": "invalid content length"}, 400)
            return
        if length > MAX_UPLOAD_BYTES:
            self._json({"ok": False, "error": "image exceeds 25 MB"}, 413)
            return
        raw = self.rfile.read(length) if length else b""

        if path == "/api/scene-complete":
            release_scene()
            self._json({"ok": True})
            return

        if path == "/api/detect-cards":
            t0 = time.time()
            with STATE["lock"]:
                STATE["browser_last_frame"] = raw
                STATE["browser_last_frame_at"] = time.time()
            if not _SCAN_LOCK.acquire(blocking=False):
                self._json({"ok": False, "retry": True,
                            "error": "scanner busy"}, 429)
                return
            reserve_scene()
            try:
                try:
                    result = detect_uploaded_scene(raw)
                except Exception as exc:
                    result = {"ok": False,
                              "error": f"invalid scene image: {exc}"}
            finally:
                _SCAN_LOCK.release()
            result["request_ms"] = int((time.time() - t0) * 1000)
            self._json(result)
            return

        if path == "/api/scan-frame":
            t0 = time.time()
            if not _SCAN_LOCK.acquire(timeout=3.0):
                self._json({"ok": False, "retry": True,
                            "error": "scanner busy"}, 429)
                return
            try:
                # Waiting for the lock can take seconds; a client that gave up
                # in the meantime (proxy aborted: auto stopped, tab closed)
                # has closed the socket. Skip its frame instead of spending
                # ~0.9 s of OCR on an answer nobody will read. A running OCR
                # batch is not interrupted.
                if _client_gone(self.connection):
                    print(f"[scan] skipped: client disconnected after "
                          f"{int((time.time() - t0) * 1000)}ms in queue", flush=True)
                    self.close_connection = True
                    return
                try:
                    session = re.sub(r"[^\w-]", "", self.headers.get("X-Scan-Session") or "")[:60]
                    result = scan_frame(raw, session=session or None)
                except Exception as exc:
                    result = {"ok": False, "error": f"invalid frame: {exc}"}
            finally:
                _SCAN_LOCK.release()
            result["request_ms"] = int((time.time() - t0) * 1000)
            # Sanitised here too: direct callers bypass the proxy's allowlist,
            # and this string is printed into the log verbatim.
            client = re.sub(r"[^\w .:=,/-]", "", self.headers.get("X-Scan-Client") or "")[:120]
            if client:
                result["client"] = client
            _debug_log_frame(raw, result)
            self._json(result)
            return

        if path == "/api/scan-scene":
            if self.headers.get("X-Scene-Protocol") != "3":
                self._json({"ok": False, "error":
                            "outdated scanner tab; reload this page"}, 409)
                return
            t0 = time.time()
            if not _SCAN_LOCK.acquire(blocking=False):
                self._json({"ok": False, "retry": True,
                            "error": "scanner busy"}, 429)
                return
            reserve_scene()
            try:
                try:
                    payload = json.loads(raw.decode("utf-8") or "{}")
                    result = scan_scene_batch(payload)
                except Exception as exc:
                    result = {"ok": False,
                              "error": f"invalid scene batch: {exc}"}
            finally:
                _SCAN_LOCK.release()
            result["request_ms"] = int((time.time() - t0) * 1000)
            batch_results = result.get("results") or []
            batch_summary = {
                key: result.get(key) for key in
                ("ok", "matched", "attempted", "timings", "request_ms")
            }
            batch_summary["results"] = [{
                key: entry.get(key) for key in
                ("scene_number", "ok", "error", "title", "ocr",
                 "identified", "footer_ocr", "timings")
            } for entry in batch_results]
            with STATE["lock"]:
                STATE["last_batch"] = batch_summary
                if batch_results:
                    STATE["last_attempt"] = batch_results[-1]
            self._json(result)
            return

        if path == "/api/scan-image":
            t0 = time.time()
            auto_mode = query.get("auto", ["0"])[0] == "1"
            requested_source = self.headers.get("X-Scan-Source", "")
            source = (requested_source
                      if requested_source in {"browser-camera", "scene-card"}
                      else "browser-camera" if auto_mode
                      else "uploaded-image")
            if source == "browser-camera":
                with STATE["lock"]:
                    STATE["browser_last_frame"] = raw
                    STATE["browser_last_frame_at"] = time.time()
            if auto_mode and scene_active():
                self._json({"ok": False, "retry": True,
                            "error": "scene scan active"}, 429)
                return
            box_hint = None
            quad_hint = None
            if (source == "scene-card"
                    and self.headers.get("X-Scene-Protocol") != "2"):
                self._json({"ok": False, "error":
                            "outdated scene client; refresh the scanner"}, 409)
                return
            if source == "scene-card":
                reserve_scene()
                with STATE["lock"]:
                    STATE["browser_last_scene_frame"] = raw
                try:
                    values = self.headers.get("X-Card-Box", "").split(",")
                    if len(values) == 4:
                        box_hint = tuple(int(round(float(value)))
                                         for value in values)
                except ValueError:
                    box_hint = None
                try:
                    quad_values = self.headers.get("X-Card-Quad", "").split(",")
                    if len(quad_values) == 8:
                        values = [float(value) for value in quad_values]
                        quad_hint = list(zip(values[::2], values[1::2]))
                except ValueError:
                    quad_hint = None
            if not _SCAN_LOCK.acquire(blocking=False):
                self._json({"ok": False, "retry": True,
                            "error": "scanner busy"}, 429)
                return
            try:
                try:
                    result = scan_uploaded(raw, source=source,
                                           auto_mode=auto_mode,
                                           box_hint=box_hint,
                                           quad_hint=quad_hint)
                except Exception as exc:
                    result = {"ok": False, "error": f"invalid image: {exc}"}
            finally:
                _SCAN_LOCK.release()
            result["request_ms"] = int((time.time() - t0) * 1000)
            with STATE["lock"]:
                STATE["last_attempt"] = result
            self._json(result)
            return

        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            body = {}
        if path == "/api/scan":
            t0 = time.time()
            if not _SCAN_LOCK.acquire(blocking=False):
                self._json({"ok": False, "retry": True,
                            "error": "scanner busy"}, 429)
                return
            try:
                try:
                    res = run_scan(self.cam)
                except Exception as e:
                    res = {"ok": False, "error": str(e)}
            finally:
                _SCAN_LOCK.release()
            res["request_ms"] = int((time.time() - t0) * 1000)
            self._json(res)
        elif path == "/api/auto":
            if not self.cam and body.get("on"):
                self._json({"auto": False,
                            "error": "auto-scan requires a live USB camera"}, 400)
                return
            with STATE["lock"]:
                STATE["auto"] = bool(body.get("on"))
                # API clients can resume auto mode without immediately
                # recounting a card already present after a server restart.
                suppress_current = (STATE["auto"]
                                    and body.get("capture_current") is False)
                STATE["last_auto_fp"] = (
                    self.cam.status.get("fp") if suppress_current else None)
                STATE["auto_status"] = ("same card" if suppress_current
                                        else "settling" if STATE["auto"]
                                        else "off")
                STATE["auto_similarity"] = 1.0 if suppress_current else None
            log("auto mode:", STATE["auto"])
            self._json({"auto": STATE["auto"]})
        elif path == "/api/record":
            name = (body.get("name") or "").strip()
            if not name:
                self._json({"ok": False, "error": "name required"}, 400)
                return
            result = record_named(name, body.get("history_id"))
            self._json(result, 200 if result.get("ok") else 400)
        elif path == "/api/history/clear":
            removed = HISTORY.clear()
            with STATE["lock"]:
                if STATE["last"]:
                    STATE["last"]["history"] = None
            self._json({"ok": True, "removed": removed, "history": 0})
        elif path == "/api/history/delete":
            entry_id = str(body.get("id") or "")
            if not entry_id:
                self._json({"ok": False, "error": "history id required"}, 400)
                return
            removed = HISTORY.remove(entry_id)
            if removed:
                with STATE["lock"]:
                    last_history = ((STATE["last"] or {}).get("history") or {})
                    if (last_history.get("entry") or {}).get("id") == entry_id:
                        STATE["last"]["history"] = None
            self._json({"ok": removed, "removed": removed,
                        "history": HISTORY.count()}, 200 if removed else 404)
        else:
            self._json({"error": "not found"}, 404)

    def _card_image(self, path):
        """Proxy/cache an exact Scryfall printing image for the local UI."""
        card_id = path.rsplit("/", 1)[-1].lower()
        if not re.fullmatch(r"[0-9a-f-]{36}", card_id):
            self._json({"error": "invalid card id"}, 400)
            return
        printing = PRINTINGS_BY_ID.get(card_id)
        image_url = (printing or {}).get("image")
        if not image_url:
            self._json({"error": "exact card image unavailable"}, 404)
            return
        cache_path = os.path.join(CARD_IMAGE_DIR, f"{card_id}.jpg")
        # The last-result panel and history grid can request the same uncached
        # image simultaneously. Stripe locks prevent duplicate downloads and
        # two handlers racing over one temporary file.
        cache_lock = _CARD_IMAGE_LOCKS[hash(card_id) % len(_CARD_IMAGE_LOCKS)]
        with cache_lock:
            if not os.path.exists(cache_path):
                tmp_path = cache_path + ".tmp"
                try:
                    response = requests.get(image_url, headers={
                        "User-Agent": "BrentMTGCardScan/1.0",
                        "Accept": "image/jpeg,image/*;q=0.8",
                    }, timeout=20)
                    response.raise_for_status()
                    body = response.content
                    if len(body) > 12 * 1024 * 1024:
                        raise ValueError("card image exceeds cache limit")
                    with open(tmp_path, "wb") as f:
                        f.write(body)
                    os.replace(tmp_path, cache_path)
                except Exception as exc:
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
                    self._json({"error": f"card image fetch failed: {exc}"}, 502)
                    return
            with open(cache_path, "rb") as f:
                body = f.read()
        self._send(200, body, "image/jpeg", {
            "Cache-Control": "public, max-age=604800, immutable",
        })

    def _export_history(self):
        """Download the current history as UTF-8 CSV for spreadsheets."""
        fields = ["name", "set", "set_code", "collector_number",
                  "scryfall_id", "rarity", "count", "first_seen",
                  "last_seen", "image"]
        output = io.StringIO(newline="")
        writer = csv.DictWriter(output, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        for entry in HISTORY.list():
            row = {key: entry.get(key, "") for key in fields}
            # Prevent spreadsheet formula execution without changing the
            # visible card title when the CSV is opened.
            for key, value in row.items():
                if isinstance(value, str) and value.startswith(("=", "+", "-", "@")):
                    row[key] = "'" + value
            writer.writerow(row)
        filename = f"mtg-scan-history-{datetime.now():%Y-%m-%d}.csv"
        body = ("\ufeff" + output.getvalue()).encode("utf-8")
        self._send(200, body, "text/csv; charset=utf-8", {
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        })

    def _static(self, path):
        # Saved scan crops and migrated legacy history images.
        rel = path[len("/media/"):]
        rel = rel.replace("\\", "/")
        if ".." in rel:
            self._json({"error": "bad path"}, 400)
            return
        p = os.path.normpath(os.path.join(APP_DIR, rel))
        try:
            inside = (os.path.normcase(os.path.commonpath([APP_DIR, p]))
                      == os.path.normcase(APP_DIR))
        except ValueError:
            inside = False
        if not inside or not os.path.isfile(p):
            self._json({"error": "not found"}, 404)
            return
        ctype = "image/jpeg" if p.lower().endswith((".jpg", ".jpeg")) \
            else "image/png"
        with open(p, "rb") as f:
            self._send(200, f.read(), ctype)

    def _mjpeg(self):
        if not self.cam:
            self._json({"error": "USB camera disabled"}, 503)
            return
        self.send_response(200)
        self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        # Stream the native frames straight through: the ring already holds
        # complete JPEGs (ffmpeg -c:v copy), so there is no decode/resize/
        # encode step - the loop just copies bytes. Native frame rate with
        # essentially zero server CPU per frame; the browser scales the 4K
        # <img> down for us.
        last_sent = None
        try:
            while True:
                jpeg = self.cam.latest_jpeg() if self.cam else None
                if not jpeg:
                    time.sleep(0.3)
                    continue
                if jpeg is last_sent:
                    time.sleep(0.02)  # no new frame; don't resend the same one
                    continue
                last_sent = jpeg
                self.wfile.write(b"--frame\r\n")
                self.wfile.write(b"Content-Type: image/jpeg\r\n")
                self.wfile.write(f"Content-Length: {len(jpeg)}\r\n\r\n".encode())
                self.wfile.write(jpeg)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
                time.sleep(0.02)
        # On Windows a closed browser tab surfaces as ConnectionAbortedError
        # (WSAECONNABORTED), which is not a ConnectionResetError - a plain
        # `except (BrokenPipeError, ConnectionResetError)` left these unhandled.
        except OSError:
            pass

# -------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port", nargs="?", type=int, default=8321)
    ap.add_argument("--host", default="127.0.0.1",
                    help="bind address; use 0.0.0.0 for trusted-LAN phones")
    ap.add_argument("--camera-device", default="Document Camera",
                    help="DirectShow device used only with --server-camera")
    ap.add_argument("--server-camera", action="store_true",
                    help="legacy mode: let the server open a DirectShow camera")
    ap.add_argument("--no-camera", action="store_true",
                    help=argparse.SUPPRESS)
    args = ap.parse_args()

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    load_oracle()
    load_printings()
    HISTORY.load()
    init_ocr()
    threading.Thread(target=_prewarm_cached_reference_features,
                     daemon=True).start()

    cam = None
    if args.server_camera and not args.no_camera:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            import glob
            cands = sorted(glob.glob(os.path.join(
                os.environ.get("LOCALAPPDATA", ""),
                "Microsoft", "WinGet", "Packages",
                "Gyan.FFmpeg*/*ffmpeg*", "bin", "ffmpeg*")))
            ffmpeg = cands[0] if cands else None
        if not ffmpeg:
            sys.exit("ffmpeg not found (or start with --no-camera)")
        log(f"using ffmpeg: {ffmpeg}")
        cam = Camera(ffmpeg, args.camera_device)
        threading.Thread(target=auto_loop, args=(cam,), daemon=True).start()
    Handler.cam = cam

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    shown_host = "127.0.0.1" if args.host == "0.0.0.0" else args.host
    log(f"web UI: http://{shown_host}:{args.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if cam:
            cam.close()

if __name__ == "__main__":
    main()
