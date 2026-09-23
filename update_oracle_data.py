#!/usr/bin/env python
"""Download Scryfall's current Oracle JSONL bulk file and rebuild the index."""
from __future__ import annotations

import json
import os
import tempfile
import urllib.request
from pathlib import Path

from build_oracle_index import build

BULK_API = "https://api.scryfall.com/bulk-data/oracle_cards"
USER_AGENT = "BrentMTGCardScan/1.0"


def fetch_json(url: str) -> dict:
    request = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def main() -> None:
    root = Path(__file__).resolve().parent
    data_dir = root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    target = data_dir / "oracle-cards.jsonl.gz"

    metadata = fetch_json(BULK_API)
    download_url = metadata.get("jsonl_download_uri") or metadata.get("download_uri")
    if not download_url:
        raise RuntimeError("Scryfall bulk metadata did not contain a download URI")

    request = urllib.request.Request(
        download_url, headers={"User-Agent": USER_AGENT, "Accept": "application/gzip"}
    )
    fd, tmp_name = tempfile.mkstemp(prefix="oracle-cards.", suffix=".jsonl.gz", dir=data_dir)
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(request, timeout=180) as response:
            while chunk := response.read(1024 * 1024):
                out.write(chunk)
        os.replace(tmp_name, target)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    result = build(
        target,
        data_dir / "oracle_index.json",
        data_dir / "oracle_index.meta.json",
    )
    print(
        f"Updated from Scryfall {metadata.get('updated_at')}: "
        f"{result['cards']} searchable physical card faces"
    )


if __name__ == "__main__":
    main()
