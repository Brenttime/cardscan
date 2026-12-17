"""Prepare a local reference panel by title, including all competing printings."""

import argparse
import json
import time
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("index", type=Path)
parser.add_argument("cache", type=Path)
parser.add_argument("titles", nargs="+")
args = parser.parse_args()
args.cache.mkdir(exist_ok=True, parents=True)
index = json.loads(args.index.read_text())
selected = {k: v for k, v in index.items() if v["name"] in args.titles}
for key, card in selected.items():
    target = args.cache / (card["id"] + ".jpg")
    if target.exists():
        continue
    try:
        url = card["image"]
        if not url.startswith("https://cards.scryfall.io/"):
            raise ValueError("unsupported reference")
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "CardscanReferenceExperiment/1.0",
                "Accept": "image/jpeg",
            },
        )
        with urllib.request.urlopen(req, timeout=12) as response:
            data = response.read()
        if not data.startswith(b"\xff\xd8"):
            raise ValueError("not JPEG")
        target.write_bytes(data)
    except (ValueError, OSError) as err:
        print(key, err, flush=True)
        if getattr(err, "code", None) == 429:
            raise
    time.sleep(0.55)
(args.cache / "panel.json").write_text(json.dumps(selected))
print("references", len(selected))
