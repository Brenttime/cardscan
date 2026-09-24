"""Replay saved debug frames through scan_frame locally.
usage: .venv/bin/python tests/replay_debug.py <debug dir> [N] [--fallback]
"""
import glob, json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if "--fallback" not in sys.argv:
    os.environ.setdefault("CARDSCAN_SCENE_FALLBACK", "0")
os.environ.setdefault("CARDSCAN_KEEP_CAPTURES", "0")
import server  # noqa: E402

server.load_oracle(); server.load_printings(); server.init_ocr()
args = [a for a in sys.argv[1:] if not a.startswith("--")]
files = sorted(glob.glob(os.path.join(args[0], "*.jpg")))
n = int(args[1]) if len(args) > 1 else len(files)
step = max(1, len(files) // n)
for f in files[::step][:n]:
    server._IDENTITY_CACHE.clear() if hasattr(server._IDENTITY_CACHE, "clear") else None
    raw = open(f, "rb").read()
    t = time.time()
    r = server.scan_frame(raw)
    out = []
    for x in r.get("results") or []:
        c = x.get("card") or {}
        out.append(f"{x.get('title')} -> {c.get('set')} {c.get('num')} ok={x.get('ok')} "
                   f"footer={json.dumps(x.get('footer_ocr', {}).get('collector'))} "
                   f"set={json.dumps(x.get('footer_ocr', {}).get('set'))} by={x.get('footer_ocr', {}).get('resolved_by')}")
    print(os.path.basename(f), int((time.time() - t) * 1000), "ms", out)
