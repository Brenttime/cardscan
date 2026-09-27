"""Live FRA frames: the collector line sits at ~0.82 of a loose quad and the
narrow 0.22 sweep cut the last digit ("U 029" for U 0298). Must resolve to
exactly FRA 298, and Draconic Visitor's garbled footer must stay unresolved.
usage: .venv/bin/python tests/test_fra_footer.py
"""
import glob, os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("CARDSCAN_SCENE_FALLBACK", "0")
os.environ.setdefault("CARDSCAN_TITLE_ROTATE", "0")
import server as s  # noqa: E402

s.load_oracle(); s.load_printings(); s.init_ocr()
FIX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
frames = sorted(glob.glob(os.path.join(FIX, "fra-fblthp-*.jpg")))
assert len(frames) == 2, frames   # never pass by matching nothing
for path, want in ((f, "fra:298") for f in frames):
    s._IDENTITY_CACHE.clear()
    r = s.scan_frame(open(path, "rb").read())
    got = [f"{x['card']['set']}:{x['card']['num']}" for x in r["results"] if x.get("ok")]
    assert got == [want], (os.path.basename(path), got)
s._IDENTITY_CACHE.clear()
r = s.scan_frame(open(os.path.join(FIX, "fra-draconic-garbled.jpg"), "rb").read())
assert not any(x.get("ok") for x in r["results"]), "garbled footer must not guess"
print("OK")
