#!/usr/bin/env python
"""Offline detector/OCR regressions for the local cardscan fixtures."""
from pathlib import Path
import os
import shutil
import sys
import tempfile
import time

import numpy as np
from PIL import Image, ImageEnhance

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"
CARDS = {
    "bruenor.jpg": "Bruenor Battlehammer",
    "cryogen-relic.jpg": "Cryogen Relic",
    "mole-man.jpg": "Mole Man, Moloid Master",
    "syr-gwyn.jpg": "Syr Gwyn, Hero of Ashvale",
}


def main():
    server.load_oracle()
    server.load_printings()
    for excluded in ("Boo", "Basri"):
        assert excluded not in server.ORACLE
        assert server.find_card_by_ocr(excluded) == (None, 0.0)
    for physical in ("Storm Crow", "Llanowar Elves", "Mutavault"):
        assert server.find_card_by_ocr(physical)[0] == physical
    alias_name, alias_score = server.find_card_by_ocr("Panther ldol")
    assert alias_name == "Mind's Eye" and alias_score >= 0.90
    for face in ("Delver of Secrets", "Insectile Aberration", "Fire", "Ice"):
        key, score = server.find_card_by_ocr(face)
        assert score == 1.0 and key == face and key in server.ORACLE
    assert server._footer_codes(["xxHOB 0003"]) == ["hob"]
    assert server._footer_codes(["MH3 219/281 U"]) == ["mh3"]
    assert server.identify_unique_title_printing("Batterbone")["num"] == "221"
    assert server.identify_unique_title_printing("Dowsing Device")["num"] == "146"
    assert server.identify_unique_title_printing("Diamond Pick-Axe") is None
    print("PASS physical filtering, multi-face/set lookup, and unique printings")

    holder = Image.open(FIXTURES / "holder-pocket.jpg").convert("RGB")
    box = server.detect_card_bbox(server.gray_of(holder))
    assert box is not None, "holder fixture: no card"
    x, y, w, h = box
    assert x >= 540 and y >= 320 and w <= 650 and h <= 850, (
        f"holder pocket won instead of card: {box}"
    )
    print(f"PASS holder-pocket detector: {box}")

    tiny = holder.resize((640, round(holder.height * 640 / holder.width)),
                         server.LANCZOS)
    assert server.detect_card_bbox(server.gray_of(tiny)) is not None
    print("PASS resolution-relative detector at 640 px")

    live_4k = Image.open(FIXTURES / "cryogen-live-4k.jpg").convert("RGB")
    live_box = server.detect_card_bbox(server.gray_of(live_4k))
    assert live_box is not None
    lx, ly, lw, lh = live_box
    assert 1750 <= lx <= 1900 and 650 <= ly <= 850 and 850 <= lw <= 1050 \
        and 1200 <= lh <= 1450, f"4K card face was cropped incorrectly: {live_box}"
    print(f"PASS live 4K full-card detector: {live_box}")

    angled_4k = Image.open(
        FIXTURES / "syr-gwyn-angled-live-4k.jpg").convert("RGB")
    angled_gray = server.gray_of(angled_4k)
    angled_box = server.detect_card_bbox(angled_gray)
    assert angled_box is not None
    angled_skew = server.estimate_card_skew(angled_gray, angled_box)
    assert 8.0 <= angled_skew <= 14.0, (
        f"rotated card angle was clipped or misread: {angled_skew:.1f}°")
    print(f"PASS angled live 4K detector: {angled_box}, {angled_skew:.1f}°")

    stacked_4k = Image.open(
        FIXTURES / "mole-man-stacked-live-4k.jpg").convert("RGB")
    stacked_gray = server.gray_of(stacked_4k)
    stacked_box = server.detect_card_bbox(stacked_gray)
    assert stacked_box is not None
    stacked_skew = server.estimate_card_skew(stacked_gray, stacked_box)
    assert 8.0 <= stacked_skew <= 14.0
    print(f"PASS stacked live 4K detector: {stacked_box}, {stacked_skew:.1f}°")

    browser_16x9 = Image.open(
        FIXTURES / "tri-sentinel-browser-16x9.jpg").convert("RGB")
    browser_box = server.detect_card_bbox(server.gray_of(browser_16x9))
    assert browser_box is not None
    bx, by, bw, bh = browser_box
    assert by + bh >= int(browser_16x9.height * 0.99), browser_box
    print(f"PASS browser 16:9 bottom-edge detector: {browser_box}")

    exact_art = Image.open(
        FIXTURES / "troop-of-ponies-hob-199-browser.jpg").convert("RGB")
    assert server.detect_card_bbox(server.gray_of(exact_art)) is not None
    flavor_name_art = Image.open(
        FIXTURES / "panther-idol-msc-447-browser.jpg").convert("RGB")
    assert server.detect_card_bbox(server.gray_of(flavor_name_art)) is not None
    herbie_art = Image.open(
        FIXTURES / "herbie-msc-106-browser.jpg").convert("RGB")
    assert server.detect_card_bbox(server.gray_of(herbie_art)) is not None
    fabled_art_4k = Image.open(
        FIXTURES / "fabled-passage-blb-252-browser.jpg").convert("RGB")
    fabled_scale = 2560 / max(fabled_art_4k.size)
    fabled_art = fabled_art_4k.resize(
        (round(fabled_art_4k.width * fabled_scale),
         round(fabled_art_4k.height * fabled_scale)), server.LANCZOS)
    assert server.detect_card_bbox(server.gray_of(fabled_art)) is not None
    saga_4k = Image.open(
        FIXTURES / "misty-mountains-hob-104-browser.jpg").convert("RGB")
    saga_scale = 2560 / max(saga_4k.size)
    saga_art = saga_4k.resize(
        (round(saga_4k.width * saga_scale),
         round(saga_4k.height * saga_scale)), server.LANCZOS)
    saga_box = server.detect_card_bbox(server.gray_of(saga_art))
    assert saga_box is not None and saga_box[2] >= 750, saga_box
    eagles_4k = Image.open(
        FIXTURES / "eagles-coming-hob-12-browser.jpg").convert("RGB")
    eagles_scale = 2560 / max(eagles_4k.size)
    eagles_art = eagles_4k.resize(
        (round(eagles_4k.width * eagles_scale),
         round(eagles_4k.height * eagles_scale)), server.LANCZOS)
    assert server.detect_card_bbox(server.gray_of(eagles_art)) is not None
    repositioned_4k = Image.open(
        FIXTURES / "troop-of-ponies-hob-3-repositioned.jpg").convert("RGB")
    repositioned_scale = 2560 / max(repositioned_4k.size)
    repositioned_art = repositioned_4k.resize(
        (round(repositioned_4k.width * repositioned_scale),
         round(repositioned_4k.height * repositioned_scale)), server.LANCZOS)
    repositioned_box = server.detect_card_bbox(
        server.gray_of(repositioned_art))
    assert repositioned_box is not None and repositioned_box[2] >= 450
    for exposure in (0.5, 0.65, 1.2, 1.5):
        exposed = ImageEnhance.Brightness(repositioned_art).enhance(exposure)
        exposed_box = server.detect_card_bbox(server.gray_of(exposed))
        assert exposed_box is not None
        assert abs(exposed_box[2] / repositioned_box[2] - 1.0) < 0.08
        assert abs(exposed_box[3] / repositioned_box[3] - 1.0) < 0.08

    far_art = Image.open(
        FIXTURES / "troop-of-ponies-hob-3-far-browser.jpg").convert("RGB")
    far_box = server.detect_card_bbox(server.gray_of(far_art))
    assert far_box is not None
    far_x, far_y, far_w, far_h = far_box
    assert (1200 <= far_x <= 1400 and 950 <= far_y <= 1100
            and 280 <= far_w <= 400 and 400 <= far_h <= 550), far_box
    print(f"PASS distant small-card detector: {far_box}")

    multi_scene = Image.open(
        FIXTURES / "multi-card-scene-browser.jpg").convert("RGB")
    multi_candidates = server.detect_card_bbox(
        server.gray_of(multi_scene), all_candidates=True)
    assert len(multi_candidates) == 3, multi_candidates
    multi_boxes = [candidate["box"] for candidate in multi_candidates]
    assert multi_boxes[0][0] < 100
    assert 1050 < multi_boxes[1][0] < 1250
    assert 1750 < multi_boxes[2][0] < 1900
    assert all(candidate["score"] >= 4.0 for candidate in multi_candidates)
    original_scene = server.detect_uploaded_scene(
        (FIXTURES / "multi-card-scene-browser.jpg").read_bytes())
    shifted_scene = server.detect_uploaded_scene(
        (FIXTURES / "multi-card-scene-shifted-browser.jpg").read_bytes())
    assert len(shifted_scene["candidates"]) == 2

    def signature_similarity(a, b):
        # The browser compares artwork grids with one-cell translation to
        # tolerate detector jitter while retaining the 0.90 confidence gate.
        av, bv = np.asarray(a, dtype=float).reshape(8, 12, 3), np.asarray(b, dtype=float).reshape(8, 12, 3)
        scores = []
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                aa = av[max(0,dy):min(8,8+dy), max(0,dx):min(12,12+dx)].ravel()
                bb = bv[max(0,-dy):min(8,8-dy), max(0,-dx):min(12,12-dx)].ravel()
                scores.append(float(aa @ bb / (np.linalg.norm(aa) * np.linalg.norm(bb))))
        return max(scores)

    assert signature_similarity(
        original_scene["candidates"][1]["signature"],
        shifted_scene["candidates"][0]["signature"]) > 0.90
    assert signature_similarity(
        original_scene["candidates"][2]["signature"],
        shifted_scene["candidates"][1]["signature"]) > 0.90
    assert signature_similarity(
        original_scene["candidates"][1]["signature"],
        shifted_scene["candidates"][1]["signature"]) < 0.80
    gloin_scene = server.detect_uploaded_scene(
        (FIXTURES / "multi-card-gloin-browser.jpg").read_bytes())
    assert len(gloin_scene["candidates"]) == 4, gloin_scene["candidates"]
    assert [candidate["box"][0] for candidate in gloin_scene["candidates"]] == \
        sorted(candidate["box"][0] for candidate in gloin_scene["candidates"])
    rotated_scene = server.detect_uploaded_scene(
        (FIXTURES / "multi-card-rotated-bone-shard-browser.jpg").read_bytes())
    rotated_candidates = [candidate for candidate in rotated_scene["candidates"]
                          if candidate.get("quad") and 1100 < candidate["box"][0] < 1300
                          and candidate["box"][1] < 300]
    assert len(rotated_candidates) == 1, rotated_scene["candidates"]
    assert len(rotated_candidates[0]["quad"]) == 4
    edge = np.asarray(rotated_candidates[0]["quad"][1]) - rotated_candidates[0]["quad"][0]
    assert 40 <= abs(np.degrees(np.arctan2(edge[1], edge[0]))) <= 60
    squall_scene = server.detect_uploaded_scene(
        (FIXTURES / "multi-card-squall-scene-browser.jpg").read_bytes())
    squall_candidates = [candidate for candidate in squall_scene["candidates"]
                         if candidate["source"] == "chroma"
                         and candidate["box"][0] < 1000]
    assert len(squall_candidates) == 1, squall_scene["candidates"]
    assert len(squall_candidates[0]["quad"]) == 4
    five_card_scene = server.detect_uploaded_scene(
        (FIXTURES / "five-card-clean-scene-browser.jpg").read_bytes())
    assert len(five_card_scene["candidates"]) == 5, \
        five_card_scene["candidates"]
    assert sum(bool(candidate.get("quad"))
               for candidate in five_card_scene["candidates"]) >= 4
    print(f"PASS five-card, rotated, and full-art detection: {multi_boxes}")

    assert server.init_ocr() and server._OCR_BACKEND == "rapidocr-ppocrv6"
    print("PASS resident PP-OCRv6 initialized")

    fingerprints = {}
    for filename, expected in CARDS.items():
        image = Image.open(FIXTURES / filename).convert("RGB")
        gray = server.gray_of(image)
        box = server.detect_card_bbox(gray)
        assert box is not None, f"{filename}: no card"
        x, y, w, h = box
        crop = image.crop((x, y, x + w, y + h))
        fingerprints[filename] = server.card_fingerprint(crop)
        skew = server.estimate_card_skew(gray, box)
        started = time.perf_counter()
        name, score, raw = server.ocr_name(crop, skew)
        elapsed_ms = (time.perf_counter() - started) * 1000
        assert name == expected, (
            f"{filename}: expected {expected!r}, got {name!r} from {raw!r}"
        )
        assert elapsed_ms < 250, f"{filename}: warm OCR took {elapsed_ms:.0f} ms"
        print(f"PASS {expected}: score={score:.3f}, OCR={elapsed_ms:.0f} ms")

    names = list(fingerprints)
    highest_cross_card = max(
        server.fp_sim(fingerprints[names[i]], fingerprints[names[j]])
        for i in range(len(names)) for j in range(i + 1, len(names))
    )
    assert highest_cross_card < server.AUTO_SAME_SIM, (
        f"auto fingerprint conflates cards: {highest_cross_card:.3f}"
    )
    print(f"PASS auto fingerprint separation: max={highest_cross_card:.3f}")

    # Exercise the complete detector -> OCR -> local lookup -> history path
    # without touching the user's real history or captures.
    old_history_json, old_history, old_out = (
        server.HISTORY_JSON, server.HISTORY, server.OUT_DIR
    )
    temp_dir = tempfile.mkdtemp(prefix="cardscan-regression-")
    try:
        server.HISTORY_JSON = os.path.join(temp_dir, "history.json")
        server.OUT_DIR = os.path.join(temp_dir, "out")
        os.makedirs(server.OUT_DIR)
        server.HISTORY = server.ScanHistory()
        for filename, expected in CARDS.items():
            started = time.perf_counter()
            result = server.scan_image(
                Image.open(FIXTURES / filename).convert("RGB"), source="usb-camera"
            )
            elapsed_ms = (time.perf_counter() - started) * 1000
            assert result.get("ok") and result["identified"]["name"] == expected, result
            assert result.get("printing_exact") is True, result
            assert result["timings"]["total_ms"] < 900 and elapsed_ms < 1000, result
            print(f"PASS end-to-end {expected}: {result['timings']['total_ms']} ms")

        live_result = server.scan_image(live_4k, source="usb-camera")
        assert live_result.get("ok"), live_result
        assert live_result["identified"]["name"] == "Cryogen Relic", live_result
        assert live_result["timings"]["total_ms"] < 900, live_result
        print(f"PASS live 4K end-to-end Cryogen Relic: "
              f"{live_result['timings']['total_ms']} ms")

        angled_result = server.scan_image(angled_4k, source="usb-camera")
        assert angled_result.get("ok"), angled_result
        assert angled_result["identified"]["name"] == "Syr Gwyn, Hero of Ashvale"
        assert angled_result["timings"]["total_ms"] < 900, angled_result
        print(f"PASS angled live 4K Syr Gwyn: "
              f"{angled_result['timings']['total_ms']} ms")

        stacked_result = server.scan_image(stacked_4k, source="usb-camera")
        assert stacked_result.get("ok"), stacked_result
        assert stacked_result["identified"]["name"] == "Mole Man, Moloid Master"
        assert stacked_result.get("rectified") is True
        assert stacked_result["timings"]["total_ms"] < 900, stacked_result
        print(f"PASS stacked live 4K Mole Man: "
              f"{stacked_result['timings']['total_ms']} ms")

        browser_result = server.scan_image(
            browser_16x9, source="browser-camera")
        assert browser_result.get("ok"), browser_result
        assert browser_result["identified"]["name"] == \
            "Tri-Sentinel, Act of Vengeance"
        assert browser_result["timings"]["total_ms"] < 900, browser_result
        print(f"PASS browser 16:9 Tri-Sentinel: "
              f"{browser_result['timings']['total_ms']} ms")

        exact_art_result = server.scan_image(
            exact_art, source="browser-camera")
        assert exact_art_result.get("ok"), exact_art_result
        assert exact_art_result["identified"]["name"] == "Troop of Ponies"
        assert exact_art_result.get("printing_exact") is True
        assert exact_art_result["card"]["set"] == "hob"
        assert exact_art_result["card"]["num"] == "199"
        assert exact_art_result["card"]["id"] == \
            "6cbcd606-b864-4b81-9596-e7788befdd1f"
        print(f"PASS exact artwork HOB #199: "
              f"{exact_art_result['timings']['total_ms']} ms")

        flavor_result = server.scan_image(
            flavor_name_art, source="browser-camera")
        assert flavor_result.get("ok"), flavor_result
        assert flavor_result["identified"]["name"] == \
            "Panther Idol (Mind's Eye)"
        assert flavor_result["identified"]["face"] == "Mind's Eye"
        assert flavor_result.get("printing_exact") is True
        assert flavor_result["card"]["set"] == "msc"
        assert flavor_result["card"]["num"] == "447"
        assert flavor_result["card"]["id"] == \
            "8964caf6-d545-41c2-adec-ea3f20c95c77"
        assert flavor_result["timings"]["total_ms"] < 900
        print(f"PASS flavor-name extended art MSC #447: "
              f"{flavor_result['timings']['total_ms']} ms")

        herbie_result = server.scan_image(
            herbie_art, source="browser-camera")
        assert herbie_result.get("ok"), herbie_result
        assert herbie_result.get("printing_exact") is True
        assert herbie_result["identified"]["name"] == \
            "H.E.R.B.I.E., Lovable Robot"
        assert herbie_result["card"]["set"] == "msc"
        assert herbie_result["card"]["num"] == "106"
        assert herbie_result["card"]["id"] == \
            "5e2f9f4c-dbdd-4da6-b08f-1f4d3fcb1328"
        assert herbie_result["timings"]["total_ms"] < 900
        print(f"PASS high-footer MSC #106: "
              f"{herbie_result['timings']['total_ms']} ms")

        fabled_started = time.perf_counter()
        fabled_result = server.scan_image(
            fabled_art, source="browser-camera")
        fabled_wall_ms = (time.perf_counter() - fabled_started) * 1000
        assert fabled_result.get("ok"), fabled_result
        assert fabled_result.get("printing_exact") is True
        assert fabled_result["identified"]["name"] == "Fabled Passage"
        assert fabled_result["card"]["set"] == "blb"
        assert fabled_result["card"]["num"] == "252"
        assert fabled_result["card"]["id"] == \
            "8809830f-d8e1-4603-9652-0ad8b00234e9"
        assert fabled_result["timings"]["total_ms"] < 500
        assert fabled_wall_ms < 700
        print(f"PASS shifted stacked title BLB #252: "
              f"{fabled_result['timings']['total_ms']} ms")

        saga_result = server.scan_image(
            saga_art, source="browser-camera")
        assert saga_result.get("ok"), saga_result
        assert saga_result.get("printing_exact") is True
        assert saga_result["identified"]["name"] == \
            "The Misty Mountains Cold"
        assert saga_result["card"]["set"] == "hob"
        assert saga_result["card"]["num"] == "104"
        assert saga_result["card"]["id"] == \
            "3d5f35ff-4146-4844-9da5-031461cc8c05"
        assert saga_result["timings"]["total_ms"] < 400
        print(f"PASS low-contrast Saga silhouette HOB #104: "
              f"{saga_result['timings']['total_ms']} ms")

        eagles_result = server.scan_image(
            eagles_art, source="browser-camera")
        assert eagles_result.get("ok"), eagles_result
        assert eagles_result.get("printing_exact") is True
        assert eagles_result["identified"]["name"] == \
            "The Eagles Are Coming!"
        assert eagles_result["card"]["set"] == "hob"
        assert eagles_result["card"]["num"] == "12"
        assert eagles_result["card"]["id"] == \
            "0bda1b62-47fc-42c2-a841-ccad8ea0db48"
        assert eagles_result["footer_ocr"]["geometry_scale"]["height"] > 1.0
        assert eagles_result["timings"]["total_ms"] < 500
        print(f"PASS geometry-relative footer recovery HOB #12: "
              f"{eagles_result['timings']['total_ms']} ms")

        repositioned_result = server.scan_image(
            repositioned_art, source="browser-camera")
        assert repositioned_result.get("ok"), repositioned_result
        assert repositioned_result.get("printing_exact") is True
        assert repositioned_result["identified"]["name"] == "Troop of Ponies"
        assert repositioned_result["card"]["set"] == "hob"
        assert repositioned_result["card"]["num"] == "3"
        assert repositioned_result["card"]["id"] == \
            "0b4b1c59-bcec-4779-9e27-0e6f9feb4e11"
        assert repositioned_result["timings"]["total_ms"] < 400
        print(f"PASS repositioned/darker/smaller HOB #3: "
              f"{repositioned_result['timings']['total_ms']} ms")

        far_started = time.perf_counter()
        far_result = server.scan_image(far_art, source="browser-camera")
        far_wall_ms = (time.perf_counter() - far_started) * 1000
        assert far_result.get("ok"), far_result
        assert far_result.get("printing_exact") is True
        assert far_result["identified"]["name"] == "Troop of Ponies"
        assert far_result["card"]["set"] == "hob"
        assert far_result["card"]["num"] == "3"
        assert far_result["card"]["id"] == \
            "0b4b1c59-bcec-4779-9e27-0e6f9feb4e11"
        assert far_result["timings"]["total_ms"] < 500, far_result
        assert far_wall_ms < 700, far_result
        print(f"PASS distant small-card HOB #3: "
              f"{far_result['timings']['total_ms']} ms")

        shifted_scene_art = Image.open(
            FIXTURES / "multi-card-scene-shifted-browser.jpg").convert("RGB")
        scene_expectations = (
            ((1149, 558, 429, 598), "Batterbone",
             "94266c32-774f-42fa-84d7-7b646c950587"),
            ((1818, 706, 468, 654), "Dowsing Device",
             "3d715e9f-223d-462e-8ce3-eebbaf1cd021"),
        )
        scene_started = time.perf_counter()
        for scene_box, expected_name, expected_id in scene_expectations:
            sx, sy, sw, sh = scene_box
            scene_crop = shifted_scene_art.crop((sx, sy, sx + sw, sy + sh))
            scene_result = server.scan_image(
                scene_crop, source="scene-card",
                box_hint=(0, 0, scene_crop.width, scene_crop.height))
            assert scene_result.get("ok"), scene_result
            assert scene_result["identified"]["name"] == expected_name
            assert scene_result["identified"]["via"] == \
                "unique physical printing"
            assert scene_result["card"]["id"] == expected_id
            assert scene_result["timings"]["total_ms"] < 200
        scene_total_ms = (time.perf_counter() - scene_started) * 1000
        assert scene_total_ms < 400
        print(f"PASS two-card scene exact identification: "
              f"{scene_total_ms:.0f} ms")

        squall_art = Image.open(
            FIXTURES / "multi-card-squall-scene-browser.jpg").convert("RGB")
        squall_crop = server._warp_card_quad(
            squall_art, squall_candidates[0]["quad"])
        squall_result = server.scan_image(
            squall_crop, source="scene-card",
            box_hint=(0, 0, squall_crop.width, squall_crop.height))
        assert squall_result.get("ok"), squall_result
        assert squall_result["identified"]["name"] == \
            "Squall Leonhart (Danitha Capashen, Paragon)"
        assert squall_result["identified"]["via"] == "unique printed title"
        assert squall_result["card"]["set"] == "fca"
        assert squall_result["card"]["num"] == "22"
        assert squall_result["card"]["id"] == \
            "210ff924-215e-4ae8-8706-5af3891c6605"
        assert squall_result["timings"]["total_ms"] < 900
        print(f"PASS borderless flavor-title FCA #22: "
              f"{squall_result['timings']['total_ms']} ms")

        sentinel_native = Image.open(
            FIXTURES / "sentinel-pip-118-native-scene.jpg").convert("RGB")
        sentinel_result = server.scan_image(
            sentinel_native, source="scene-card",
            box_hint=(44, 193, 627, 876))
        assert sentinel_result.get("ok"), sentinel_result
        assert sentinel_result["identified"]["name"] == "Sentinel Sarah Lyons"
        assert sentinel_result["identified"]["via"] == "title+set+collector"
        assert sentinel_result["card"]["set"] == "pip"
        assert sentinel_result["card"]["num"] == "118"
        assert sentinel_result["card"]["id"] == \
            "23b76965-528c-48f9-9ee6-332b09cae664"
        assert sentinel_result["timings"]["total_ms"] < 400
        print(f"PASS early scene-footer PIP #118: "
              f"{sentinel_result['timings']['total_ms']} ms")

        gloin_native = Image.open(
            FIXTURES / "gloin-ltr-132-native-scene.jpg").convert("RGB")
        saved_card_image_dir = server.CARD_IMAGE_DIR
        try:
            server.CARD_IMAGE_DIR = str(ROOT / "tests" / "reference_cards")
            with server._REFERENCE_LOCK:
                server._REFERENCE_FEATURES.clear()
            gloin_result = server.scan_image(
                gloin_native, source="scene-card",
                box_hint=(26, 27, 657, 917))
        finally:
            server.CARD_IMAGE_DIR = saved_card_image_dir
        assert not gloin_result.get("ok") and gloin_result.get("retry")
        assert gloin_result["title"] == "Glóin, Dwarf Emissary"
        assert gloin_result["footer_ocr"]["visual"]["status"] == "uncertain"
        assert gloin_result["footer_ocr"]["visual"][
            "reference_similarity"] >= 0.97
        assert gloin_result["footer_ocr"]["title_geometry"]["top_edge"] is True
        assert gloin_result["timings"]["total_ms"] < 900
        print(f"PASS indistinguishable promo printing is not guessed: "
              f"{gloin_result['timings']['total_ms']} ms")

        rotated_art = Image.open(
            FIXTURES / "multi-card-rotated-bone-shard-browser.jpg").convert("RGB")
        bonehoard_crop = server._warp_card_quad(
            rotated_art, rotated_candidates[0]["quad"])
        saved_card_image_dir = server.CARD_IMAGE_DIR
        try:
            server.CARD_IMAGE_DIR = str(ROOT / "tests" / "reference_cards")
            bonehoard_result = server.scan_image(
                bonehoard_crop, source="scene-card",
                box_hint=(0, 0, bonehoard_crop.width, bonehoard_crop.height))
        finally:
            server.CARD_IMAGE_DIR = saved_card_image_dir
        assert bonehoard_result.get("ok"), bonehoard_result
        assert bonehoard_result["identified"]["name"] == "Bonehoard"
        assert bonehoard_result["identified"]["via"] == "title+visual printing"
        assert bonehoard_result["card"]["set"] == "nec"
        assert bonehoard_result["card"]["num"] == "147"
        assert bonehoard_result["card"]["id"] == \
            "57c0258f-f464-4f52-b234-ba44a76d932a"
        assert bonehoard_result["footer_ocr"]["visual"]["margin"] >= 0.025
        assert bonehoard_result["timings"]["total_ms"] < 900
        print(f"PASS 50-degree visual-print recovery NEC #147: "
              f"{bonehoard_result['timings']['total_ms']} ms")

        # A title-only result must remain private: no result publication and
        # no history mutation if exact printing data cannot be resolved.
        history_before = server.HISTORY.count()
        saved_printings = server.PRINTINGS
        try:
            server.PRINTINGS = {}
            unresolved = server.scan_image(
                herbie_art, source="browser-camera")
        finally:
            server.PRINTINGS = saved_printings
        assert not unresolved.get("ok") and unresolved.get("retry")
        assert unresolved.get("error") == "exact printing not resolved"
        assert unresolved.get("printing_exact") is False
        assert server.HISTORY.count() == history_before
        print("PASS unresolved printing is never published or recorded")

        with server.STATE["lock"]:
            server.STATE.update({
                "browser_last_fp": None,
                "browser_candidate_fp": None,
                "browser_candidate_box": None,
                "browser_candidate_count": 0,
                "browser_absent_since": None,
            })
        browser_frame = Image.open(FIXTURES / "bruenor.jpg").convert("RGB")
        browser_first = server.scan_image(
            browser_frame, source="browser-camera", auto_mode=True)
        browser_second = server.scan_image(
            browser_frame, source="browser-camera", auto_mode=True)
        browser_third = server.scan_image(
            browser_frame, source="browser-camera", auto_mode=True)
        assert browser_first.get("settling"), browser_first
        assert browser_second.get("ok"), browser_second
        assert browser_third.get("duplicate"), browser_third
        print("PASS browser-camera stability and duplicate suppression")

        removed = server.HISTORY.clear()
        assert removed == len(CARDS) + 13 and server.HISTORY.list() == []
        assert Path(server.HISTORY_JSON).exists()
        print(f"PASS clear history: removed {removed} entries")
    finally:
        server.HISTORY_JSON, server.HISTORY, server.OUT_DIR = (
            old_history_json, old_history, old_out
        )
        shutil.rmtree(temp_dir, ignore_errors=True)

    print("ALL REGRESSIONS PASSED")


if __name__ == "__main__":
    main()
