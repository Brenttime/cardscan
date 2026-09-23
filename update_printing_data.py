#!/usr/bin/env python
"""Download Scryfall Default Cards bulk data and rebuild exact-printing index."""
from __future__ import annotations

import json
import os
import tempfile
import urllib.request
from pathlib import Path

from build_printing_index import build

BULK_API = "https://api.scryfall.com/bulk-data/default_cards"
USER_AGENT = "BrentMTGCardScan/1.0"


def main() -> None:
    root = Path(__file__).resolve().parent
    data_dir = root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    with urllib.request.urlopen(
        urllib.request.Request(BULK_API, headers=headers), timeout=60
    ) as response:
        metadata = json.load(response)
    uri = metadata.get("jsonl_download_uri") or metadata.get("download_uri")
    if not uri:
        raise RuntimeError("Scryfall did not provide a Default Cards download URI")

    target = data_dir / "default-cards.jsonl.gz"
    fd, tmp_name = tempfile.mkstemp(prefix="default-cards.", suffix=".jsonl.gz",
                                    dir=data_dir)
    try:
        request = urllib.request.Request(
            uri, headers={"User-Agent": USER_AGENT, "Accept": "application/gzip"})
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(
            request, timeout=300) as response:
            while chunk := response.read(1024 * 1024):
                out.write(chunk)
        os.replace(tmp_name, target)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    result = build(target, data_dir / "printing_index.json",
                   data_dir / "printing_index.meta.json")
    print(f"Updated {result['printings']} exact physical printings from "
          f"Scryfall {metadata.get('updated_at')}")


if __name__ == "__main__":
    main()
