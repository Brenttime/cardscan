#!/usr/bin/env python
"""Build an exact physical-printing lookup from Scryfall Default Cards bulk."""
from __future__ import annotations

import argparse
import gzip
import json
import os
import tempfile
from pathlib import Path

from build_oracle_index import image_url, is_scannable_physical_card


def normalize_collector(value: str) -> str:
    value = str(value or "").strip().lower()
    digits = ""
    suffix = ""
    for char in value:
        if char.isdigit() and not suffix:
            digits += char
        else:
            suffix += char
    if digits:
        digits = digits.lstrip("0") or "0"
    return digits + suffix


def compact_printing(card: dict) -> dict:
    faces = []
    for face in card.get("card_faces") or []:
        faces.append({
            "name": face.get("name"),
            "printed_name": face.get("printed_name"),
            "flavor_name": face.get("flavor_name"),
            "image": image_url(face) or image_url(card),
            "mana": face.get("mana_cost"),
            "type": face.get("type_line"),
            "text": face.get("oracle_text") or "",
            "flavor": face.get("flavor_text") or "",
            "colors": face.get("colors"),
        })
    aliases = []
    for value in (
            card.get("name"), card.get("printed_name"),
            card.get("flavor_name"),
            *(face.get(field) for face in faces
              for field in ("name", "printed_name", "flavor_name"))):
        if value and value not in aliases:
            aliases.append(value)
    return {
        "id": card.get("id"),
        "oracle_id": card.get("oracle_id"),
        "name": card.get("name"),
        "printed_name": card.get("printed_name"),
        "flavor_name": card.get("flavor_name"),
        "aliases": aliases,
        "image": image_url(card) or (faces[0]["image"] if faces else None),
        "faces": faces,
        "mana": card.get("mana_cost"),
        "type": card.get("type_line"),
        "pt": (
            f"{card.get('power')}/{card.get('toughness')}"
            if card.get("power") is not None and card.get("toughness") is not None
            else card.get("loyalty") or card.get("defense")
        ),
        "text": card.get("oracle_text") or "",
        "flavor": card.get("flavor_text") or "",
        "set": card.get("set"),
        "set_name": card.get("set_name"),
        "num": card.get("collector_number"),
        "rarity": card.get("rarity"),
        "colors": card.get("colors"),
        "lang": card.get("lang"),
        "layout": card.get("layout"),
        "released_at": card.get("released_at"),
        "frame_effects": card.get("frame_effects") or [],
        "border_color": card.get("border_color"),
    }


def build(source: Path, output: Path, metadata_output: Path) -> dict:
    opener = gzip.open if source.suffix == ".gz" else open
    printings = {}
    scanned = excluded = 0
    with opener(source, "rt", encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                card = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"invalid JSON on line {line_number}: {exc}") from exc
            scanned += 1
            if not is_scannable_physical_card(card):
                excluded += 1
                continue
            set_code = str(card.get("set") or "").lower()
            number = normalize_collector(card.get("collector_number"))
            if not set_code or not number:
                excluded += 1
                continue
            key = f"{set_code}:{number}"
            current = printings.get(key)
            candidate = compact_printing(card)
            # Prefer English when a bulk edge case contains the same key twice.
            if current is None or (candidate.get("lang") == "en" and current.get("lang") != "en"):
                printings[key] = candidate

    metadata = {
        "version": 2,
        "source": str(source),
        "bulk_records": scanned,
        "excluded_records": excluded,
        "printings": len(printings),
        "set_codes": sorted({key.split(":", 1)[0] for key in printings}),
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=output.name + ".", suffix=".tmp", dir=output.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(printings, out, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp_name, output)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
    metadata_output.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    return metadata


def main() -> None:
    root = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("source", nargs="?", type=Path,
                        default=root / "data" / "default-cards.jsonl.gz")
    parser.add_argument("--output", type=Path,
                        default=root / "data" / "printing_index.json")
    parser.add_argument("--metadata", type=Path,
                        default=root / "data" / "printing_index.meta.json")
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.output, args.metadata), indent=2))


if __name__ == "__main__":
    main()
