"""Identity cache: artwork alone must never carry a printing across cards.
usage: .venv/bin/python tests/test_identity_cache.py
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server as s  # noqa: E402

SIG = [1.0] * 96
FRAME = {"width": 1080, "height": 1920}
RESULT = {"ok": True, "card": {"set": "fra", "num": "298"}}


def cand(box, eligible=True):
    return {"number": 1, "box": box, "eligible": eligible, "signature": SIG}


def seed(now=100.0, box=(185, 778, 608, 856)):
    s._IDENTITY_CACHE.clear()
    s._IDENTITY_CACHE.append({"signature": SIG, "box": box, "seen": now, "result": RESULT})


# Same card, still in view next frame: reused.
seed(); s._refresh_identity_cache([cand((187, 780, 608, 856))], FRAME, 101.0)
assert s._cached_identity(SIG, (187, 780, 608, 856)) is RESULT

# Card lifted (empty frame): gone, even if the same art comes back.
seed(); s._refresh_identity_cache([], FRAME, 101.0)
s._refresh_identity_cache([cand((185, 778, 608, 856))], FRAME, 102.0)
assert s._cached_identity(SIG, (185, 778, 608, 856)) is None

# Blurred / clipped view of it: gone.
seed(); s._refresh_identity_cache([cand((185, 778, 608, 856), eligible=False)], FRAME, 101.0)
assert s._cached_identity(SIG) is None

# Gap longer than _IDENTITY_GAP_S (auto paused, card swapped): gone.
seed(); s._refresh_identity_cache([cand((185, 778, 608, 856))], FRAME, 100.0 + s._IDENTITY_GAP_S + 0.1)
assert s._cached_identity(SIG) is None

# Same art appears somewhere else in the frame (a second copy / a reprint): not it.
seed(); s._refresh_identity_cache([cand((10, 10, 300, 420))], FRAME, 101.0)
assert s._cached_identity(SIG, (10, 10, 300, 420)) is None

# Two adjacent same-art cards near one entry: ambiguous -> dropped (one-to-one).
seed(); s._refresh_identity_cache([cand((185, 778, 300, 420)), cand((300, 800, 300, 420))], FRAME, 101.0)
assert s._cached_identity(SIG) is None

# Two entries near one candidate: ambiguous -> both dropped.
s._IDENTITY_CACHE.clear()
s._IDENTITY_CACHE.append({"signature": SIG, "box": (185, 778, 300, 420), "seen": 100.0, "result": RESULT})
s._IDENTITY_CACHE.append({"signature": SIG, "box": (215, 790, 300, 420), "seen": 100.0, "result": {"ok": True}})
s._refresh_identity_cache([cand((200, 785, 300, 420))], FRAME, 101.0)
assert len(s._IDENTITY_CACHE) == 0

# Session scoping: another scanner (or no session) never sees this one's cache.
seed(); s._SESSION["id"] = "a"
s._set_identity_session("b")
assert len(s._IDENTITY_CACHE) == 0
seed(); s._SESSION["id"] = "a"
s._set_identity_session(None)
assert len(s._IDENTITY_CACHE) == 0
seed(); s._SESSION["id"] = "a"
s._set_identity_session("a")
assert len(s._IDENTITY_CACHE) == 1

# Only title-proven answers are cached: a footer-proven printing could be a
# same-art reprint swapped in between frames.
assert "title+set+collector" not in s._TITLE_PROVEN

print("OK")
