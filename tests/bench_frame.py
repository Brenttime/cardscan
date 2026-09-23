"""Benchmark the one-shot /api/scan-frame core on every fixture."""
from pathlib import Path
import sys, time, os, tempfile, io
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server
from PIL import Image
server.load_oracle(); server.load_printings(); server.init_ocr()
tmp = tempfile.mkdtemp()
server.OUT_DIR = tmp; server.HISTORY_JSON = os.path.join(tmp, "h.json"); server.HISTORY = server.ScanHistory()
server.CARD_IMAGE_DIR = str(ROOT / "tests/reference_cards")
names = sys.argv[1:] or sorted(p.name for p in (ROOT / "tests/fixtures").glob("*.jpg"))
maxdim = int(os.environ.get("MAXDIM", "0"))
tot = ok_tot = 0
for f in names:
    raw = (ROOT / "tests/fixtures" / f).read_bytes()
    if maxdim:
        im = Image.open(io.BytesIO(raw)).convert("RGB")
        k = maxdim / max(im.size)
        if k < 1:
            im = im.resize((round(im.width * k), round(im.height * k)), Image.Resampling.LANCZOS)
        b = io.BytesIO(); im.save(b, "JPEG", quality=88); raw = b.getvalue()
    server._IDENTITY_CACHE.clear()
    t = time.perf_counter(); r = server.scan_frame(raw); ms = round((time.perf_counter() - t) * 1000)
    t = time.perf_counter(); r2 = server.scan_frame(raw); ms2 = round((time.perf_counter() - t) * 1000)
    ok = sum(bool(x.get("ok")) for x in r["results"])
    elig = sum(bool(c.get("eligible")) for c in r["candidates"])
    tot += ms; ok_tot += ok
    print(f[:34].ljust(34), f"{ok}/{elig}", f"cold={ms}", f"warm={ms2}",
          {k: v for k, v in r["timings"].items() if k in ("detect_ms", "batch_title_batch_ms", "batch_footer_batch_ms")})
print("sum", tot, "matched", ok_tot)
