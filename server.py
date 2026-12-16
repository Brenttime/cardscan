#!/usr/bin/env python3
"""Scan Lab: a shared testing workspace for the Scrybox camera scanner.

No upstream: the scanner and its models are local snapshots. Only run data
and snapshots persist, never the tray or a user collection.
"""
import asyncio
import json
import os
import re
import ssl
import time
from datetime import datetime, timezone
from pathlib import Path

import sqlite3
from aiohttp import web

ROOT = Path(__file__).resolve().parent
WS = ROOT / "workspace"
RUNS = WS / "runs"
STATIC = ROOT / "static"
SNAP = ROOT / "snapshot"
PORT = int(os.environ.get("SCANLAB_PORT", "5300"))
RUN_ID = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")

subscribers: set[asyncio.Queue] = set()


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def active_run():
    p = WS / "active"
    rid = p.read_text().strip() if p.exists() else ""
    return rid if rid and (RUNS / rid).is_dir() else None


def append(rid, name, obj):
    with open(RUNS / rid / name, "a") as f:
        f.write(json.dumps(obj, separators=(",", ":")) + "\n")


def broadcast(kind, data):
    msg = json.dumps({"kind": kind, "data": data})
    for q in list(subscribers):
        if q.qsize() < 500:
            q.put_nowait(msg)


def read_jsonl(path):
    if not path.exists():
        return []
    out = []
    for line in path.read_text().splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def event(rid, kind, **fields):
    ev = {"t": now_iso(), "kind": kind, **fields}
    if rid:
        append(rid, "events.jsonl", ev)
    broadcast("event", ev)
    return ev


# ---------------------------------------------------------------- lab API
async def api_state(_req):
    runs = []
    for d in sorted(RUNS.iterdir(), reverse=True) if RUNS.exists() else []:
        meta = json.loads((d / "meta.json").read_text()) if (d / "meta.json").exists() else {}
        runs.append({"id": d.name, **meta})
    return web.json_response({"active": active_run(), "runs": runs[:50]})


async def api_run_get(req):
    rid = req.match_info["rid"]
    d = RUNS / rid
    if not RUN_ID.match(rid) or not d.is_dir():
        raise web.HTTPNotFound()
    return web.json_response({
        "id": rid,
        "meta": json.loads((d / "meta.json").read_text()),
        "telemetry": read_jsonl(d / "telemetry.jsonl"),
        "events": read_jsonl(d / "events.jsonl"),
        "expected": (d / "expected.txt").read_text() if (d / "expected.txt").exists() else "",
    })


async def api_run_start(req):
    body = await req.json()
    name = re.sub(r"[^A-Za-z0-9_-]+", "-", body.get("name") or "run").strip("-")[:40] or "run"
    rid = datetime.now().strftime("%Y%m%d-%H%M%S-") + name
    d = RUNS / rid
    (d / "frames").mkdir(parents=True)
    meta = {"name": body.get("name") or name, "started": now_iso(), "ended": None,
            "goal": body.get("goal", "")}
    (d / "meta.json").write_text(json.dumps(meta, indent=1))
    (d / "expected.txt").write_text(body.get("expected", ""))
    (WS / "active").write_text(rid)
    event(rid, "run-start", run=rid, by=body.get("by", "brent"))
    broadcast("state", {"active": rid})
    return web.json_response({"id": rid})


async def api_run_stop(_req):
    rid = active_run()
    if rid:
        mp = RUNS / rid / "meta.json"
        meta = json.loads(mp.read_text())
        meta["ended"] = now_iso()
        mp.write_text(json.dumps(meta, indent=1))
        event(rid, "run-stop", run=rid)
    (WS / "active").write_text("")
    broadcast("state", {"active": None})
    return web.json_response({"stopped": rid})


async def api_expected(req):
    rid = req.match_info["rid"]
    if not RUN_ID.match(rid) or not (RUNS / rid).is_dir():
        raise web.HTTPNotFound()
    text = (await req.json()).get("text", "")
    (RUNS / rid / "expected.txt").write_text(text)
    broadcast("expected", {"run": rid, "text": text})
    return web.json_response({"ok": True})


async def api_event(req):
    """Markers, notes and chat. by=brent|totoro."""
    body = await req.json()
    kind = body.get("kind", "note")
    if kind not in {"note", "marker", "chat"}:
        raise web.HTTPBadRequest(text="kind")
    ev = event(active_run(), kind, by=body.get("by", "brent"), text=str(body.get("text", ""))[:4000],
               label=body.get("label"))
    if not active_run():
        append_global(ev)
    return web.json_response(ev)


def append_global(ev):
    with open(WS / "chat.jsonl", "a") as f:
        f.write(json.dumps(ev) + "\n")


async def api_chat(_req):
    return web.json_response(read_jsonl(WS / "chat.jsonl")[-200:])


async def api_snapshot(req):
    """JPEG grabbed by the lab page from the scanner's <video>."""
    rid = active_run()
    if not rid:
        return web.json_response({"error": "no active run"}, status=409)
    data = await req.read()
    if len(data) > 12_000_000:
        raise web.HTTPRequestEntityTooLarge(max_size=12_000_000, actual_size=len(data))
    fname = f"snap-{int(time.time() * 1000)}.jpg"
    (RUNS / rid / "frames" / fname).write_bytes(data)
    ev = event(rid, "snapshot", file=fname, auto=req.query.get("auto") == "1",
               w=req.query.get("w"), h=req.query.get("h"))
    return web.json_response(ev)


async def api_frame_file(req):
    rid, fname = req.match_info["rid"], req.match_info["fname"]
    p = RUNS / rid / "frames" / fname
    if not RUN_ID.match(rid) or not RUN_ID.match(fname) or not p.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(p)


async def api_stream(req):
    resp = web.StreamResponse(headers={"Content-Type": "text/event-stream",
                                       "Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
    await resp.prepare(req)
    q: asyncio.Queue = asyncio.Queue()
    subscribers.add(q)
    try:
        await resp.write(b": hi\n\n")
        while True:
            try:
                msg = await asyncio.wait_for(q.get(), 15)
                await resp.write(f"data: {msg}\n\n".encode())
            except asyncio.TimeoutError:
                await resp.write(b": ping\n\n")
    except (ConnectionResetError, asyncio.CancelledError):
        pass
    finally:
        subscribers.discard(q)
    return resp


async def lab_static(req):
    path = req.match_info.get("path") or "index.html"
    p = (STATIC / path).resolve()
    if not str(p).startswith(str(STATIC) + os.sep) or not p.is_file():
        raise web.HTTPNotFound()
    resp = web.FileResponse(p)
    resp.headers["Cache-Control"] = "no-cache"
    # Same isolation as the app so the same-origin scanner iframe keeps threads.
    resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    resp.headers.update(isolation_headers(req.headers.get("User-Agent", "")))
    return resp


# ---------------------------------------------------------------- harness app
APP = ROOT / "app"


def isolation_headers(ua: str) -> dict:
    # Mirror Scrybox coep: WebKit has no credentialless, so it gets require-corp.
    webkit = ("AppleWebKit" in ua and "Chrome/" not in ua) or "CriOS" in ua or "FxiOS" in ua
    return {"Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp" if webkit else "credentialless",
            "Cross-Origin-Resource-Policy": "same-origin"}


def app_file(path: str):
    """Built harness file for this path, or None."""
    rel = "scanlab.html" if path in ("/", "/index.html", "/scanlab.html") else path.lstrip("/")
    p = (APP / rel).resolve()
    if str(p).startswith(str(APP.resolve()) + os.sep) and p.is_file():
        return p
    return None


async def serve_app(req, p: Path):
    resp = web.FileResponse(p)
    resp.headers.update(isolation_headers(req.headers.get("User-Agent", "")))
    immutable = p.parent.name == "assets"
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable" if immutable else "no-cache"
    return resp


build_lock = asyncio.Lock()


async def api_build(_req):
    """Rebuild the harness from this checkout."""
    if build_lock.locked():
        return web.json_response({"ok": False, "log": "build already running"}, status=409)
    async with build_lock:
        broadcast("build", {"state": "running"})
        proc = await asyncio.create_subprocess_exec(str(ROOT / "build.sh"), stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.STDOUT)
        out, _ = await proc.communicate()
        log = out.decode(errors="replace")[-6000:]
        ok = proc.returncode == 0
        event(active_run(), "build", ok=ok, text=log.strip().splitlines()[-1] if log.strip() else "")
        broadcast("build", {"state": "done", "ok": ok, "log": log})
        return web.json_response({"ok": ok, "log": log})


# ---------------------------------------------------------------- local lab
def tee_telemetry(body: bytes):
    try:
        j = json.loads(body)
    except ValueError:
        return
    rid = active_run()
    base = {"session": j.get("session"), "platform": j.get("platform"), "device": j.get("device"),
            "rx": now_iso()}
    for rec in j.get("records") or []:
        row = {**base, **rec}
        if rid:
            append(rid, "telemetry.jsonl", row)
        broadcast("telemetry", row)


async def telemetry(req):
    body = await req.read()
    try:
        data = json.loads(body)
        if not isinstance(data, dict) or not isinstance(data.get('records'), list) or not all(isinstance(r, dict) for r in data['records']):
            raise ValueError()
    except ValueError:
        raise web.HTTPBadRequest()
    tee_telemetry(body)
    return web.json_response({'ok': True})


async def catalog(app):
    db = sqlite3.connect((SNAP / 'catalog.db').as_uri() + '?mode=ro&immutable=1', uri=True)
    try:
        app['db'] = db
        yield
    finally:
        db.close()


async def lookup(req):
    body = await req.json()
    choices = req.path.endswith('/choices')
    items = body.get('ids' if choices else 'results') if isinstance(body, dict) else None
    if not isinstance(items, list) or len(items) > 250:
        raise web.HTTPBadRequest()
    results = []
    for item in items:
        uid = item if choices else item.get('scryfallId') if isinstance(item, dict) else None
        if not isinstance(uid, str):
            raise web.HTTPBadRequest()
        row = req.app['db'].execute('SELECT data FROM cards WHERE id=?', (uid,)).fetchone()
        if row is None:
            return web.json_response({'ok': False, 'error': 'Printing missing from lab snapshot'}, status=404)
        card = json.loads(row[0])
        results.append(card if choices else {'ok': True, 'number': item.get('number'), 'card': card, 'scryfallId': uid})
    return web.json_response({'ok': True, ('cards' if choices else 'results'): results})


async def search(req):
    rows = req.app['db'].execute('SELECT data FROM cards WHERE name=? LIMIT 250', (req.query.get('name',''),))
    return web.json_response([json.loads(row[0]) for row in rows])


async def scanner_files(req):
    p = app_file(req.path)
    if not p:
        raise web.HTTPNotFound()
    return await serve_app(req, p)


async def model(req):
    return await serve_app(req, req.app['models'][req.path])


def make_app():
    RUNS.mkdir(parents=True, exist_ok=True)
    app = web.Application(client_max_size=16 * 1024 * 1024)
    app.cleanup_ctx.append(catalog)
    r = app.router
    r.add_get("/lab", lambda _r: web.HTTPFound("/lab/"))
    r.add_get("/lab/api/state", api_state)
    r.add_get("/lab/api/stream", api_stream)
    r.add_get("/lab/api/chat", api_chat)
    r.add_post("/lab/api/run/start", api_run_start)
    r.add_post("/lab/api/run/stop", api_run_stop)
    r.add_get("/lab/api/run/{rid}", api_run_get)
    r.add_put("/lab/api/run/{rid}/expected", api_expected)
    r.add_post("/lab/api/event", api_event)
    r.add_post("/lab/api/snapshot", api_snapshot)
    r.add_post("/lab/api/build", api_build)
    r.add_get("/lab/api/run/{rid}/frames/{fname}", api_frame_file)
    r.add_get("/lab/", lab_static)
    r.add_get("/lab/{path:.+}", lab_static)
    manifest = json.loads((SNAP / 'manifest.json').read_text())
    models = {'/models/cornelius.onnx': SNAP / 'cornelius.onnx'}
    for name in ['manifest.json', manifest['index'], manifest['rec'], manifest['dict']]:
        models['/scan-assets/' + name] = SNAP / name
    app['models'] = models
    for path in models:
        r.add_get(path, model)
    r.add_post('/api/cardscan/telemetry', telemetry)
    r.add_post('/api/cardscan/cards', lookup)
    r.add_post('/api/cardscan/choices', lookup)
    r.add_get('/api/search', search)
    r.add_get('/{tail:.*}', scanner_files)
    return app


if __name__ == "__main__":
    ctx = None
    if os.environ.get("SCANLAB_TLS") == "1":
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(ROOT / "certs" / "cert.pem", ROOT / "certs" / "key.pem")
    web.run_app(make_app(), host=os.environ.get("SCANLAB_HOST", "127.0.0.1"), port=PORT, ssl_context=ctx, access_log=None)