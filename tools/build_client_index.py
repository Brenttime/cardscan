"""Build the compact index the in-browser Scrybox scanner resolves against.

The browser pipeline (bindarr shared/clientScan) ports find_card_by_ocr and
_resolve_footer_candidates. This script reuses server.py's own loaders so the
client sees exactly the title list, exclusions, aliases and printing keys the
server does, then drops everything the resolver does not read (rules text,
images, faces...). Output is gzipped JSON, a few MB.

    .venv/bin/python tools/build_client_index.py OUT_DIR [--model PATH]

Writes OUT_DIR/scan-index.<hash>.json.gz, OUT_DIR/<model>.<hash>.onnx,
OUT_DIR/rec-dict.<hash>.txt and OUT_DIR/manifest.json (the only unhashed file).
"""
import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import server  # noqa: E402

def _default_model():
    # The recognizer the sidecar itself runs (RapidOCR's bundled PP-OCRv6 small).
    import rapidocr
    return os.path.join(os.path.dirname(rapidocr.__file__), "models",
                        "PP-OCRv6_rec_small.onnx")


def _hashed(out_dir, stem, ext, data):
    digest = hashlib.sha256(data).hexdigest()[:12]
    name = f"{stem}.{digest}{ext}"
    for old in os.listdir(out_dir):
        if old.startswith(stem + ".") and old.endswith(ext) and old != name:
            os.remove(os.path.join(out_dir, old))
    with open(os.path.join(out_dir, name), "wb") as fh:
        fh.write(data)
    return name, digest


# Printing metadata for the scanner's printing GUESS (a title proven, its
# printing not: the client picks the scan session's set, else the newest
# regular printing). Appended columns; resolvers read only [id, set, num].
#   [3] released_at as yyyymmdd (0 when unknown)
#   [4] flags: 1 = variant treatment (showcase, extended art, borderless,
#       inverted, etched, full art, a Scryfall promo_type such as boosterfun),
#       2 = promo / reprint-product set, 4 = old card frame (1993/1997/2003:
#       its collector number sits on the copyright line), 8 = one finish only
#       (a collector / bonus slot beside the set's two-finish main printing).
# frame / promo_types are not in the printing index; they come from
# DATA_DIR/default-cards.jsonl.gz when present (else flags 1/2 only).
_VARIANT_FX = {"showcase", "extendedart", "inverted", "etched", "fullart"}
_PROMO_SET = ("promo", "secret lair", "the list", "mystery booster", "playtest",
              "judge", "prerelease", "league", "arena", "championship", "store",
              "play network", "magicfest", "gift", "bundle")


def _released(p):
    d = str(p.get("released_at") or "").replace("-", "")
    return int(d) if d.isdigit() and len(d) == 8 else 0


_CARD_META = None
_OLD_FRAMES = {"1993", "1997", "2003"}


def _card_meta():
    # id -> (frame, promo_types, full_art) from Scryfall default-cards, if available.
    global _CARD_META
    if _CARD_META is None:
        _CARD_META = {}
        path = os.environ.get("CARDSCAN_DEFAULT_CARDS") or os.path.join(server.DATA_DIR, "default-cards.jsonl.gz")
        if os.path.exists(path):
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip().rstrip(",")
                    if not line.startswith("{"):
                        continue
                    c = json.loads(line)
                    _CARD_META[c.get("id")] = (c.get("frame"), c.get("promo_types") or [], bool(c.get("full_art")), len(c.get("finishes") or ["nonfoil", "foil"]))
        else:
            print(f"warning: {path} missing; printing flags without frame/promo_types", file=sys.stderr)
    return _CARD_META


# promo_types that name a product line or source material, not a printed
# treatment: every Universes Beyond card carries 'universesbeyond' (and FIN its
# game, 'ffvii'...), so counting them made the regular printing tie its own
# showcase and blocked the first-look printing guess (2026-11-10, TRK).
def _treatment_tags(promo_types):
    return [t for t in promo_types
            if t not in ("universesbeyond", "sourcematerial") and not re.fullmatch(r"ff[ivx]+|fftactics|ffcc", t)]


def _variant_flags(p):
    fx = set(p.get("frame_effects") or [])
    frame, promo_types, full_art, finishes = _card_meta().get(p.get("id"), (None, [], False, 2))
    flags = 0
    # full_art is dropped by the printing index; it comes from default-cards.
    if fx & _VARIANT_FX or p.get("border_color") == "borderless" or full_art or _treatment_tags(promo_types):
        flags |= 1
    if frame in _OLD_FRAMES:
        flags |= 4
    # One finish only (foil-only / nonfoil-only): a collector or bonus sheet
    # slot beside the set's main two-finish printing (soa 102 / 167 vs 37).
    if finishes == 1:
        flags |= 8
    name = str(p.get("set_name") or "").lower()
    code = str(p.get("set") or "")
    # Scryfall promo sets are 'p' + the parent code (psos, pw25, pwcs).
    if any(w in name for w in _PROMO_SET) or (len(code) == 4 and code.startswith("p")):
        flags |= 2
    return flags


def build_index():
    server.load_oracle()
    server.load_printings()
    names = list(server.NORM_LIST)
    name_ix = {n: i for i, n in enumerate(names)}
    canon = [server.norm_name(server.NORM_MAP[n]) for n in names]
    # Printings referenced by any title (every printing has one).
    pid, printings = {}, []

    def pidx(p):
        key = p["id"]
        if key not in pid:
            pid[key] = len(printings)
            printings.append([p["id"], p["set"], str(p.get("num") or ""),
                              _released(p), _variant_flags(p)])
        return pid[key]

    by_title = {}
    for title, matches in server.PRINTINGS_BY_TITLE.items():
        by_title[title] = [pidx(p) for p in matches]
    # server.PRINTINGS is keyed "set:num.lower()"; the client rebuilds that key
    # from these two columns, so nothing else is shipped.
    unique_alias = {
        c: [[a, pidx(p)] for a, p in lst]
        for c, lst in server.UNIQUE_ALIASES_BY_CANONICAL.items()}
    return {
        "v": 1,
        "names": names,
        # Aliases (printed/flavor names) resolve to their canonical title.
        "canon": {str(i): c for i, c in enumerate(canon) if c != names[i]},
        "excluded": sorted(server.EXCLUDED_NAMES),
        "sets": list(server.SET_CODES),
        "printings": printings,
        "byTitle": by_title,
        "uniqueAlias": unique_alias,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out_dir")
    ap.add_argument("--model", default=None)
    args = ap.parse_args()
    args.model = args.model or _default_model()
    os.makedirs(args.out_dir, exist_ok=True)
    index = build_index()
    raw = json.dumps(index, separators=(",", ":"), ensure_ascii=False).encode()
    index_name, _ = _hashed(args.out_dir, "scan-index", ".json.gz",
                            gzip.compress(raw, 9, mtime=0))

    import onnxruntime  # the dictionary rides in the model's metadata
    sess = onnxruntime.InferenceSession(args.model, providers=["CPUExecutionProvider"])
    chars = sess.get_modelmeta().custom_metadata_map["character"]
    dict_name, _ = _hashed(args.out_dir, "rec-dict", ".txt", chars.encode())
    with open(args.model, "rb") as fh:
        model_bytes = fh.read()
    stem = os.path.splitext(os.path.basename(args.model))[0]
    model_name, _ = _hashed(args.out_dir, stem, ".onnx", model_bytes)
    manifest = {"v": 1, "index": index_name, "rec": model_name, "dict": dict_name,
                "bytes": sum(os.path.getsize(os.path.join(args.out_dir, n))
                             for n in (index_name, model_name, dict_name))}
    with open(os.path.join(args.out_dir, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    print(json.dumps(manifest))


if __name__ == "__main__":
    main()
