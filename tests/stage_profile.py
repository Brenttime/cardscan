"""Per-fixture stage timings for the scene pipeline (no user data touched)."""
from pathlib import Path
import sys, time, io, json, os, tempfile
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT)); sys.path.insert(0, str(ROOT / "tests"))
import server
from replay_scenes import payload_for
from PIL import Image

server.load_oracle(); server.load_printings(); server.init_ocr()
tmp = tempfile.mkdtemp()
server.OUT_DIR = tmp; server.HISTORY_JSON = os.path.join(tmp, "h.json"); server.HISTORY = server.ScanHistory()
server.CARD_IMAGE_DIR = str(ROOT / "tests/reference_cards")
calls = []
orig = server._recognize_scene_strips
def wrapped(strips):
    t = time.perf_counter(); r = orig(strips)
    calls.append((len(strips), round((time.perf_counter()-t)*1000)))
    return r
server._recognize_scene_strips = wrapped
names = sys.argv[1:] or sorted(p.name for p in (ROOT/"tests/fixtures").glob("*.jpg"))
tot = []
for f in names:
    raw = (ROOT / "tests/fixtures" / f).read_bytes()
    calls.clear()
    t = time.perf_counter()
    det = server.detect_uploaded_scene(raw)
    td = time.perf_counter()
    with Image.open(io.BytesIO(raw)) as im:
        payload = payload_for(im.convert("RGB"), det["candidates"])
    tp = time.perf_counter()
    if not payload["cards"]:
        print(f[:34].ljust(34), "no eligible"); continue
    res = server.scan_scene_batch(payload)
    ms = round((time.perf_counter()-t)*1000 - (tp-td)*1000)
    ok = sum(bool(r.get("ok")) for r in res["results"])
    tot.append(ms)
    tm = res["timings"]
    print(f[:34].ljust(34), f"{ok}/{len(res['results'])}", f"total={ms}", f"det={round((td-t)*1000)}",
          f"title={tm['title_batch_ms']} foot={tm['footer_batch_ms']} pub={tm['publish_ms']}", calls)
print("sum", sum(tot))
