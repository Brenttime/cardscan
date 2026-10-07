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
