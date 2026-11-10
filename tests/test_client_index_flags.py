"""Variant flags in the client index: product-line promo tags are not treatments."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import build_client_index as b  # noqa: E402

META = {
    "regular-ub": (None, ["universesbeyond"], False, 2),
    "showcase-ub": (None, ["universesbeyond"], False, 2),
    "surge-ub": (None, ["surgefoil", "universesbeyond"], False, 1),
    "fin-regular": (None, ["universesbeyond", "ffvii"], False, 2),
    "fin-boosterfun": (None, ["boosterfun", "ffvii"], False, 2),
    "plain": (None, [], False, 2),
}
b._CARD_META = META
b._card_meta = lambda: META


def flags(pid, **kw):
    return b._variant_flags({"id": pid, "set": "trk", "set_name": "Star Trek", **kw})


assert flags("regular-ub") & 1 == 0, "universesbeyond alone is not a treatment"
assert flags("fin-regular") & 1 == 0, "a franchise tag alone is not a treatment"
assert flags("showcase-ub", frame_effects=["showcase"]) & 1, "showcase stays a variant"
assert flags("surge-ub") & 1 and flags("surge-ub") & 8, "surge foil stays a variant, single finish"
assert flags("fin-boosterfun") & 1, "boosterfun stays a variant"
assert flags("plain", border_color="borderless") & 1, "borderless stays a variant"
assert flags("plain") == 0
print("OK test_client_index_flags")
