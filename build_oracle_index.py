#!/usr/bin/env python
"""Build the local, scan-time MTG title index from Scryfall Oracle bulk data.

The old index keyed raw bulk rows by name before filtering. A same-named token
could therefore overwrite a real card, and card-face images/names were lost.
This builder filters physical cards first and emits one searchable record per
printed face/title while preserving the parent Oracle identity.
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import tempfile
from collections import Counter
from pathlib import Path

EXCLUDED_LAYOUTS = {
    "art_series",
    "double_faced_token",
    "emblem",
    "front_card",
    "token",
}


def image_url(obj: dict) -> str | None:
    images = obj.get("image_uris") or {}
    for key in ("large", "normal", "png", "border_crop", "small"):
        if images.get(key):
            return images[key]
    return None


def is_scannable_physical_card(card: dict) -> bool:
    type_line = (card.get("type_line") or "").strip().lower()
    return (
        card.get("object") == "card"
        and not card.get("digital", False)
        and "paper" in (card.get("games") or [])
        and card.get("layout") not in EXCLUDED_LAYOUTS
        and not re.match(r"^(token|emblem)\b", type_line)
        and type_line not in {"card", "art card"}
    )


def compact_record(card: dict, face: dict | None = None, face_index: int = 0) -> dict:
    source = face or card
    visible_name = source.get("name") or card["name"]
    parent_name = card["name"]
    colors = source.get("colors")
    if colors is None:
        colors = card.get("colors")
    return {
        "id": card.get("id"),
        "oracle_id": card.get("oracle_id"),
        "name": visible_name,
        "full_name": parent_name,
        "face_index": face_index if face is not None else None,
        "image": image_url(source) or image_url(card),
        "mana": source.get("mana_cost", card.get("mana_cost")),
        "type": source.get("type_line", card.get("type_line")),
        "pt": (
            f"{source.get('power')}/{source.get('toughness')}"
            if source.get("power") is not None and source.get("toughness") is not None
            else source.get("loyalty") or source.get("defense")
        ),
        "text": source.get("oracle_text") or "",
        "flavor": source.get("flavor_text") or "",
        "set": card.get("set"),
        "set_name": card.get("set_name"),
        "num": card.get("collector_number"),
        "rarity": card.get("rarity"),
        "colors": colors,
        "lang": card.get("lang"),
        "layout": card.get("layout"),
        "released_at": card.get("released_at"),
    }


def record_priority(record: dict) -> tuple:
    """Prefer a high-quality, recent representative when a title is ambiguous."""
    return (
        bool(record.get("image")),
        record.get("lang") == "en",
        record.get("released_at") or "",
    )


def build(source: Path, output: Path, metadata_output: Path) -> dict:
    opener = gzip.open if source.suffix == ".gz" else open
    by_title: dict[str, dict] = {}
    counts: Counter[str] = Counter()
    ambiguous_titles: Counter[str] = Counter()
    excluded_titles: set[str] = set()

    with opener(source, "rt", encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                card = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"invalid JSON on line {line_number}: {exc}") from exc
            counts["bulk_records"] += 1
            if not is_scannable_physical_card(card):
                counts["excluded_records"] += 1
                counts[f"excluded_layout:{card.get('layout')}"] += 1
                excluded_titles.add(card.get("name") or "")
                excluded_titles.update(
                    face.get("name") or "" for face in (card.get("card_faces") or [])
                )
                continue
            counts["physical_cards"] += 1

            faces = card.get("card_faces") or []
            # Split/adventure cards often use one combined image but still have
            # independently printed titles. Index each title against that image.
            records = (
                [compact_record(card, face, i) for i, face in enumerate(faces)]
                if faces
                else [compact_record(card)]
            )
            seen_on_card = set()
            for record in records:
                title = record["name"].strip()
                if not title or title in seen_on_card:
                    continue
                seen_on_card.add(title)
                counts["searchable_faces"] += 1
                previous = by_title.get(title)
                if previous is not None and previous.get("oracle_id") != record.get("oracle_id"):
                    ambiguous_titles[title] += 1
                if previous is None or record_priority(record) > record_priority(previous):
                    by_title[title] = record

    titles_output = output.with_name("oracle_titles.json")
    metadata = {
        "version": 3,
        "source": str(source),
        "titles_index": titles_output.name,
        "cards": len(by_title),
        "with_images": sum(bool(c.get("image")) for c in by_title.values()),
        "with_collector_numbers": sum(bool(c.get("num")) for c in by_title.values()),
        "multi_face_titles": sum(c.get("face_index") is not None for c in by_title.values()),
        "ambiguous_title_count": len(ambiguous_titles),
        "ambiguous_titles": sorted(ambiguous_titles),
        # Preserve rejected printed titles so exact token/insert OCR cannot
        # fuzzily resolve to a similarly named real card. Real card titles
        # always win when a token happens to share their name.
        "excluded_titles": sorted(
            title for title in excluded_titles if title and title not in by_title
        ),
        "counts": dict(sorted(counts.items())),
    }

    output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=output.name + ".", suffix=".tmp", dir=output.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(by_title, out, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp_name, output)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    # The recognition service needs only membership and normalized title
    # matching at runtime; exact card details come from printing_index.json.
    # A compact title array avoids loading the much larger representative-card
    # records and saves substantial resident memory on every server start.
    fd, tmp_name = tempfile.mkstemp(
        prefix=titles_output.name + ".", suffix=".tmp", dir=output.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(sorted(by_title), out, ensure_ascii=False,
                      separators=(",", ":"))
        os.replace(tmp_name, titles_output)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    metadata_output.write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return metadata


def main() -> None:
    root = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "source", nargs="?", type=Path, default=root / "data" / "oracle-cards.jsonl.gz"
    )
    parser.add_argument(
        "--output", type=Path, default=root / "data" / "oracle_index.json"
    )
    parser.add_argument(
        "--metadata", type=Path, default=root / "data" / "oracle_index.meta.json"
    )
    args = parser.parse_args()
    metadata = build(args.source, args.output, args.metadata)
    print(json.dumps(metadata, indent=2))


if __name__ == "__main__":
    main()
