"""Set-agnostic cascade: physical footer keys, collision groups, old-frame N/T.

usage: .venv/bin/python tests/test_cascade.py   (prints OK; fails on the old code)
"""
import glob, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("CARDSCAN_SCENE_FALLBACK", "0")
os.environ.setdefault("CARDSCAN_KEEP_CAPTURES", "0")
os.environ.setdefault("CARDSCAN_TITLE_ROTATE", "0")
import server  # noqa: E402

server.load_oracle(); server.load_printings()

# 1. Data-driven physical keys: The List numbers carry the original footer.
by = {(p["set"], p["num"]): p for p in server.PRINTINGS.values()}
assert server.physical_footer(by[("plst", "ODY-129")]) == ("ody", "129")
assert server.physical_footer(by[("ody", "129")]) == ("ody", "129")
assert server.physical_footer(by[("pmei", "2020-1")])[0] == "pmei"

# 2. A footer shared by twins is NOT one printing (old code: returned ody 129).
dt = server.norm_name("Diabolic Tutor")
assert server._resolve_footer_candidates(dt, [], ["129"]) is None
assert server._resolve_footer_candidates(dt, ["ody"], ["129"]) is None
group = server._resolve_footer_group(dt, ["ody"], ["129"])
assert sorted((p["set"], p["num"]) for p in group) == [("ody", "129"), ("plst", "ODY-129")], group
# Unrelated footers of the same title still resolve to exactly one.
assert server._resolve_footer_candidates(dt, ["m12"], ["92"])["set"] == "m12"
assert server._resolve_footer_candidates(dt, [], ["129", "92"]) is None

# 3. Old-frame copyright line: N of a trailing N/T (old code: the total 249).
assert server.retro_line_number("s of the Coast LLC 50/249") == "50"
assert server.retro_line_number("TM & (c) 1993-2010") is None
assert server.retro_line_number("4/3") is None
assert server.retro_line_number("Wizards of the Coast 408") == "408"

# 3b. Astra review R1 regressions (each reproduced a wrong printing).
from unittest.mock import patch  # noqa: E402
from PIL import Image  # noqa: E402
blank = Image.new("RGB", (500, 700), "white")
# B2: a unique printed alias with a footer twin is not a proof.
assert server.identify_unique_ocr_printing("Leotau Grizalho", "Grizzled Leotau") is None
# B4: '(c) 2003/2010' is a year range.
assert server.retro_line_number("\u00a9 2003/2010") is None
def staged(texts):
    calls = []
    def rec(strips):
        calls.append(len(strips))
        line = texts(len(calls))
        return [line(i) if callable(line) else line for i in range(len(strips))], [1.0] * len(strips)
    return rec, calls
# B1: a retro choice is never replaced by a later sweep.
rec, calls = staged(lambda n: {1: "zz", 2: "of the coast llc 129/350"}.get(n, "m12 092"))
with patch.object(server, "_recognize_scene_strips", rec):
    hints, ev = server._batch_scene_printings([blank], [("Diabolic Tutor", 1.0, "Diabolic Tutor", 0)])
assert hints[0] is None and ev[0].get("choices"), (hints[0] and hints[0]["set"], ev[0])
# B3: P/T and rules digits from the added retro rows never prove a printing.
for name, line in [("Grief", "7/5"), ("Grief", "draw 7")]:
    rec, calls = staged(lambda n: (lambda i: line if n == 2 and i >= 2 else "zz"))
    with patch.object(server, "_recognize_scene_strips", rec):
        hints, ev = server._batch_scene_printings([blank], [(name, 1.0, name, 0)])
    assert hints[0] is None, (line, hints[0]["set"], hints[0]["num"])
# B5: 'N/T' needs a set that runs to #T (DRC stops at 184).
# (The retro pass itself; the later set-less global sweep is pre-existing
# behaviour and unchanged.)
rec, calls = staged(lambda n: (lambda i: "of the coast 89/303" if i >= 2 else "zz"))
hints, ev, raws = [None], [{}], [[]]
with patch.object(server, "_recognize_scene_strips", rec):
    server._retro_footer_pass([blank], [("Damn", 1.0, "Damn", 0)], [0], raws, hints, ev)
assert hints[0] is None and not ev[0].get("choices"), (hints[0], ev[0])
rec, calls = staged(lambda n: (lambda i: "of the coast 80/303" if i >= 2 else "zz"))
hints, ev, raws = [None], [{}], [[]]
with patch.object(server, "_recognize_scene_strips", rec):
    server._retro_footer_pass([blank], [("Damn", 1.0, "Damn", 0)], [0], raws, hints, ev)
assert hints[0] and (hints[0]["set"], hints[0]["num"]) == ("mh2", "80"), "a set that runs to #T still resolves"

# 3c. Astra review R2: validated retro numbers stay constraints; padded N/T
# normalizes; each total belongs to its own number.
def batch(title, rows, later=None):
    rec, calls = staged(lambda n: (lambda i: rows[i - 2] if n == 2 and i >= 2 else (later or "zz") if n == 3 else "zz"))
    with patch.object(server, "_recognize_scene_strips", rec):
        return server._batch_scene_printings([blank], [(title, 1.0, title, 0)])
h, e = batch("Damn", ["of the coast 80/303", "of the coast 89/184"], "89")
assert h[0] is None and not e[0].get("choices"), (h[0] and h[0]["set"], e[0])
h, e = batch("Damn", ["of the coast 80/505", "of the coast 89/184"])
assert h[0] is None, h[0] and h[0]["set"]
h, e = batch("Twisted Image", ["of the coast 50/249", "of the coast 408/999"])
assert h[0] is None and len(e[0].get("choices") or []) == 2, e[0]
h, e = batch("Twisted Image", ["of the coast 050/249", "of the coast 050/249"])
assert h[0] is None and len(e[0].get("choices") or []) == 2, e[0]
h, e = batch("Damn", ["7/5", "draw 7"], "zz")
assert "retro_extra" in e[0], e[0]   # diagnostics survive later sweeps

# 3d. Astra review R3: the per-card fallback (CARDSCAN_SCENE_FALLBACK=1)
# never runs without the batch's validated retro constraints.
import time  # noqa: E402
rec, _ = staged(lambda n: (lambda i: ["of the coast 80/303", "of the coast 89/184"][i - 2] if n == 2 and i >= 2 else "zz"))
with patch.dict(os.environ, {"CARDSCAN_SCENE_FALLBACK": "1"}), \
        patch.object(server, "_batch_scene_titles", return_value=[("Damn", 1.0, "Damn", 0)]), \
        patch.object(server, "_recognize_scene_strips", rec), \
        patch.object(server, "identify_exact_printing", return_value=(server.PRINTINGS["drc:89"], {"collector": ["89"], "set": []})):
    out = server._scan_prepared_scene([blank], [1], time.time())
assert not out["results"][0]["ok"], out["results"][0].get("card", {}).get("set")

# 4. Saved frames (2026-10-07, Windows webcam): Twisted Image SOM 50/249 with
# the List symbol. Old code: 'exact printing not resolved' forever. Now the
# footer is proven and the user is asked som 50 vs plst SOM-50.
server.init_ocr()
here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "cascade")
for name in ("20261007-195342-946", "20261007-195338-478"):
    server._IDENTITY_CACHE.clear()
    r = server.scan_frame(open(os.path.join(here, name + ".jpg"), "rb").read())
    res = [x for x in r["results"] if x.get("title") == "Twisted Image"][0]
    assert not res["ok"], res
    assert res["error"] == "printing needs a choice", (name, res.get("error"), res.get("footer_ocr"))
    got = sorted((c["set"], c["num"]) for c in res["footer_ocr"]["choices"])
    assert got == [("plst", "SOM-50"), ("som", "50")], got
print("OK")
