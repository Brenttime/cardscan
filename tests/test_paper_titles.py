"""Paper titles whose Oracle representative printing is digital are scannable.

usage: .venv/bin/python tests/test_paper_titles.py   (prints OK; fails on the old code)

Scryfall's oracle-cards bulk keeps one representative printing per card. When
it is digital (Smokestack -> VMA), build_oracle_index drops the title, and OCR
of the real paper card ('Smokestack', 0.91-1.00 conf) never matched
(2026-10-07: 14-16 s loops, never added).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("CARDSCAN_SCENE_FALLBACK", "0")
os.environ.setdefault("CARDSCAN_KEEP_CAPTURES", "0")
import server  # noqa: E402

server.load_oracle(); server.load_printings()

for title in ("Smokestack", "Survival of the Fittest", "Taiga", "Contagion"):
    name, score = server.find_card_by_ocr(title)
    assert name == title and score == 1.0, (title, name, score)
    assert server.norm_name(title) not in server.EXCLUDED_NAMES, title
# Its printings resolve as before (mb2 232 is Smokestack's MB2 footer).
assert any(p["set"] == "mb2" and p["num"] == "232"
           for p in server.PRINTINGS_BY_TITLE[server.norm_name("Smokestack")])
# Printed/flavor aliases of newly indexed titles work too (review R1-SF2).
assert server.find_card_by_ocr("Tower of Cirith Ungol")[0] == "Urborg"
assert server.find_card_by_ocr("Chaos Emerald")[0] == "Lotus Petal"
print("OK")
