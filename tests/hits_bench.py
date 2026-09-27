"""Hits benchmark: run scan_frame over a fixed frame set, dump sorted hits JSON.
usage: .venv/bin/python tests/hits_bench.py <out.json> <frame.jpg>...
Identity cache cleared per frame so every read is cold.
"""
import json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("CARDSCAN_SCENE_FALLBACK", "0")
os.environ.setdefault("CARDSCAN_KEEP_CAPTURES", "0")
os.environ.setdefault("CARDSCAN_TITLE_ROTATE", "0")
import server  # noqa: E402

server.load_oracle(); server.load_printings(); server.init_ocr()
out, times = {}, []
for f in sys.argv[2:]:
    c = getattr(server, "_IDENTITY_CACHE", None)
    if hasattr(c, "clear"):
        c.clear()
    t = time.time()
    r = server.scan_frame(open(f, "rb").read())
    times.append((time.time() - t) * 1000)
    hits = sorted(
        f"{(x.get('card') or {}).get('set')}:{(x.get('card') or {}).get('num')}:{x.get('title')}"
        for x in (r.get("results") or []) if x.get("ok"))
    out[os.path.basename(f)] = hits
json.dump(out, open(sys.argv[1], "w"), indent=0, sort_keys=True)
times.sort()
n = len(times)
print(f"frames={n} hits={sum(len(v) for v in out.values())} "
      f"p50={times[n // 2]:.0f}ms p90={times[int(n * 0.9)]:.0f}ms")
