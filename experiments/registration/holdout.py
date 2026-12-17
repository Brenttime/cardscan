"""Score one-target archive replays. Labels stay outside the recognition process."""

import argparse
import json
import statistics
from collections import Counter
from pathlib import Path


def score(truth, panel, runs):
    seen = set()
    totals = Counter()
    by_set = {}
    records: list[dict] = []
    for scene in runs:
        frame = scene["frame"]
        if frame in seen or frame not in truth:
            raise ValueError(f"Duplicate or unexpected input: {frame}")
        seen.add(frame)
        key = truth[frame]
        expected = panel[key]
        rows = scene["rows"]
        guesses = [row["candidate"] for row in rows if row["candidate"] is not None]
        wrong = [k for k in guesses if k != key]
        if wrong:
            status = "conflict"
        elif len(rows) > 1:
            status = "extra_rows"
        elif not rows:
            status = "miss"
        elif not guesses:
            status = "abstain"
        else:
            status = "agreement"
        totals[status] += 1
        by_set.setdefault(expected["set"], Counter())[status] += 1
        records.append(
            {
                "frame": Path(frame).name,
                "expected": key,
                "status": status,
                "candidates": [r["candidate"] for r in rows],
                "shortlisted": key in scene["shortlist"],
                "fallback": scene["fallback"],
                "shortlist_size": len(scene["shortlist"]),
                "ms": scene["ms"],
            }
        )
    if not seen or seen != set(truth):
        raise ValueError("Incomplete replay; every labeled frame is required")
    return {
        "label_source": "Historical scanner, not verified physical truth",
        "references": len(panel),
        "titles": len({v["name"] for v in panel.values()}),
        "frames": len(records),
        "results": totals,
        "by_set": by_set,
        "shortlisted": sum(r["shortlisted"] for r in records),
        "fallback": sum(r["fallback"] for r in records),
        "median_ms": statistics.median(r["ms"] for r in records),
        "records": records,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("truth", "panel", "runs", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    result = score(
        *(json.loads(path.read_text()) for path in (args.truth, args.panel, args.runs))
    )
    args.output.write_text(json.dumps(result, indent=2))
    print(json.dumps({k: v for k, v in result.items() if k != "records"}))
