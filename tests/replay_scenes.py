r"""Replay real overview -> ROI -> batch recognition without modifying user data.

Usage: .venv\Scripts\python.exe tests/replay_scenes.py --runs 3 --output report.json
Times include JPEG preparation in this Python replay, not browser latency.
"""
from pathlib import Path
import argparse
import base64
import io
import json
import os
import sys
import tempfile
import time

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server

SCENES = {
    "five-card-clean-scene-browser.jpg": {
        "210ff924-215e-4ae8-8706-5af3891c6605",  # Squall
        "868a2aa7-bcaf-409b-8802-d00ee1f2ae77",  # Gloin
        "3d715e9f-223d-462e-8ce3-eebbaf1cd021",  # Dowsing Device
        "4ae30fa7-3d1d-417f-80d7-a668236cb2c1",  # Diamond Pick-Axe
        "23b76965-528c-48f9-9ee6-332b09cae664",  # Sentinel
    },
    "multi-card-scene-shifted-browser.jpg": {
        "94266c32-774f-42fa-84d7-7b646c950587", "3d715e9f-223d-462e-8ce3-eebbaf1cd021",
    },
}


def payload_for(image, candidates):
    cards = []
    for candidate in candidates:
        if not candidate["eligible"]:
            continue
        x, y, w, h = candidate["box"]
        x0, y0 = max(0, round(x - .07*w)), max(0, round(y - .22*h))
        x1, y1 = min(image.width, round(x + 1.07*w)), min(image.height, round(y + 1.06*h))
        crop = image.crop((x0, y0, x1, y1))
        data = io.BytesIO()
        crop.save(data, "JPEG", quality=92)
        cards.append({
            "number": candidate["number"],
            "image": base64.b64encode(data.getvalue()).decode("ascii"),
            "box": [x-x0, y-y0, w, h],
            "quad": [[qx-x0, qy-y0] for qx, qy in candidate["quad"]]
                    if candidate.get("quad") else None,
        })
    return {"cards": cards}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--include-known-failures", action="store_true")
    args = parser.parse_args()
    server.load_oracle()
    server.load_printings()
    assert server.init_ocr()
    scenes = dict(SCENES)
    if args.include_known_failures:
        scenes["seven-card-desk-review.jpg"] = SCENES["five-card-clean-scene-browser.jpg"] | {
            "94266c32-774f-42fa-84d7-7b646c950587",  # Batterbone
            "57c0258f-f464-4f52-b234-ba44a76d932a",  # Bonehoard
        }
    report = []
    old = server.OUT_DIR, server.HISTORY_JSON, server.HISTORY, server.CARD_IMAGE_DIR
    with tempfile.TemporaryDirectory(prefix="cardscan-replay-") as tmp:
        server.OUT_DIR = tmp
        server.HISTORY_JSON = os.path.join(tmp, "history.json")
        server.HISTORY = server.ScanHistory()
        server.CARD_IMAGE_DIR = str(ROOT / "tests/reference_cards")
        try:
            for filename, expected in scenes.items():
                raw = (ROOT / "tests/fixtures" / filename).read_bytes()
                for run in range(args.runs):
                    started = time.perf_counter()
                    detection = server.detect_uploaded_scene(raw)
                    with Image.open(io.BytesIO(raw)) as image:
                        payload = payload_for(image.convert("RGB"), detection["candidates"])
                    result = server.scan_scene_batch(payload)
                    wall_ms = round((time.perf_counter() - started) * 1000, 1)
                    ids = {r["card"]["id"] for r in result["results"] if r.get("ok")}
                    row = {
                        "fixture": filename, "run": run+1, "expected": len(expected),
                        "detected": len(detection["candidates"]),
                        "correct": len(ids & expected), "wrong_ids": sorted(ids - expected),
                        "title_reads": [r.get("title") or (r.get("identified") or {}).get("name")
                                        for r in result["results"]],
                        "detection_ms": detection["timings"]["total_ms"],
                        "batch_timings": result["timings"], "replay_ms": wall_ms,
                    }
                    report.append(row)
                    print(json.dumps(row, ensure_ascii=False))
        finally:
            server.OUT_DIR, server.HISTORY_JSON, server.HISTORY, server.CARD_IMAGE_DIR = old
    if args.output:
        args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf8")


if __name__ == "__main__":
    main()
