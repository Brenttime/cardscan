#!/usr/bin/env python3
"""Totoro's side of Scan Lab.

  lab.py status              active run + quick stats
  lab.py say "text"          post a chat message as Totoro
  lab.py report [run-id]     per-card table + latency summary (default: active/latest)
  lab.py tail [run-id] [N]   last N chat/marker events
"""
import os
import json
import ssl
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUNS = ROOT / "workspace" / "runs"
SCHEME = "https" if os.environ.get("SCANLAB_TLS") == "1" else "http"
BASE = f"{SCHEME}://127.0.0.1:{os.environ.get('SCANLAB_PORT', '5300')}/lab/api/"
CTX = ssl._create_unverified_context()


def call(path, body=None):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, context=CTX, timeout=10) as r:
        return json.load(r)


def jl(p):
    return [json.loads(l) for l in p.read_text().splitlines() if l.strip()] if p.exists() else []


def pick(rid):
    if rid:
        return rid
    s = call("state")
    return s["active"] or (s["runs"][0]["id"] if s["runs"] else None)


def pct(a, p):
    s = sorted(a)
    return s[min(len(s) - 1, int(p * len(s)))] if s else None


def report(rid):
    d = RUNS / rid
    tel = [r for r in jl(d / "telemetry.jsonl") if r.get("mode") != "hydrate"]
    adds = [r for r in tel if r.get("outcome") == "added"]
    w = [r["waited_ms"] for r in adds if isinstance(r.get("waited_ms"), (int, float))]
    print(f"run {rid}: {len(tel)} passes, {len(adds)} adds, server={sum(r.get('answered_by') == 'server' for r in adds)}")
    if w:
        print(f"waited p50 {pct(w, .5)}  p90 {pct(w, .9)}  max {max(w)}  <=1000: {sum(v <= 1000 for v in w)}/{len(w)}")
    for r in adds:
        print(f"  {r['t'][11:23]}  {r.get('waited_ms', ''):>5}  {r.get('answered_by', ''):6}  {', '.join(r.get('hits') or [])}")
    exp = (d / "expected.txt").read_text() if (d / "expected.txt").exists() else ""
    if exp.strip():
        print("expected:\n" + exp)
    frames = list((d / "frames").glob("*.jpg"))
    print(f"frames: {len(frames)} in {d / 'frames'}")


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "status"
    if cmd == "say":
        print(call("event", {"kind": "chat", "by": "totoro", "text": " ".join(argv[2:])}))
    elif cmd == "status":
        s = call("state")
        print("active:", s["active"])
        if s["active"]:
            report(s["active"])
    elif cmd == "report":
        rid = pick(argv[2] if len(argv) > 2 else None)
        report(rid) if rid else print("no runs")
    elif cmd == "tail":
        rid = pick(argv[2] if len(argv) > 2 else None)
        n = int(argv[3]) if len(argv) > 3 else 20
        evs = [e for e in jl(RUNS / rid / "events.jsonl") if e["kind"] in ("chat", "note", "marker")]
        for e in evs[-n:]:
            print(e["t"][11:23], e.get("by"), e["kind"], e.get("label") or "", e.get("text", ""))
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv)