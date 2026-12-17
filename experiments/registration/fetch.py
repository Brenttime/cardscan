"""Prepare a local reference panel by title, including all competing printings."""

import argparse
import gzip
import json
import time
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("index", type=Path)
parser.add_argument("cache", type=Path)
parser.add_argument("titles", nargs="+")
parser.add_argument(
    "--bulk", type=Path, help="Scryfall default cards JSONL.gz with frame metadata"
)
args = parser.parse_args()
args.cache.mkdir(exist_ok=True, parents=True)
index = json.loads(args.index.read_text())
selected = {k: v for k, v in index.items() if v["name"] in args.titles}
if args.bulk:
    missing = {v["id"]: v for v in selected.values()}
    with gzip.open(args.bulk) as records:
        for line in records:
            record = json.loads(line)
            target_card = missing.pop(record["id"], None)
            if target_card is not None:
                target_card.update(
                    frame=record["frame"], promo_types=record.get("promo_types", [])
                )
    if missing:
        raise ValueError(f"{len(missing)} printing IDs absent from the bulk snapshot")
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
