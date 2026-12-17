"""Generated stamp controls, no camera frames or catalog artwork."""

import unittest

import cv2 as cv
import numpy as np
from rank import dest, rank, size, stamp_center


class StampTest(unittest.TestCase):
    def setUp(self):
        base = cv.resize(
            np.random.default_rng(72).integers(25, 110, (251, 180), dtype=np.uint8),
            size,
        )
        self.panel = {}
        self.refs = {}
        self.hits = []
        for suffix, tag, x in [
            ("", None, 0),
            ("s", "datestamped", 60),
            ("p", "promopack", 580),
        ]:
            key = "11" + suffix
            self.panel[key] = {
                "num": key,
                "name": "Test",
                "set": "ptest" if tag else "test",
                "promo_types": [tag] if tag else [],
            }
            self.refs[key] = base.copy()
            if tag:
                cv.circle(self.refs[key], (x + 35, 490), 20, 240, 8)
            self.hits.append({"quad": dest.tolist(), "key": key, "title": "Test"})

    def choose(self, scene):
        rows = rank(
            cv.GaussianBlur(scene, (0, 0), 1.8), self.refs, self.hits, self.panel
        )
        self.assertEqual(len(rows), 1)
        return rows[0]["candidate"]

    def test_regular_and_two_distinct_promo_positions(self):
        for key, image in self.refs.items():
            with self.subTest(key=key):
                self.assertEqual(self.choose(image), key)

    def test_hidden_or_missing_competitor_is_not_regular(self):
        scene = self.refs["11"].copy()
        scene[422:556, 38:150] = 80
        self.assertIsNone(self.choose(scene))
        self.hits.pop()
        self.assertIsNone(self.choose(self.refs["11"]))

    def test_conflicting_stamps(self):
        self.assertIsNone(self.choose(np.maximum(self.refs["11s"], self.refs["11p"])))

    def test_raised_symbol_cannot_be_decided_by_uncovered_border(self):
        promo = self.refs["11"].copy()
        cv.circle(promo, (615, 424), 21, 240, 9)
        self.refs["11p"] = promo
        x, y = stamp_center(self.refs["11"], promo)
        self.assertLess(y, 410)
        for k in ("11", "11p"):
            view = self.refs[k].copy()
            view[y + 8 : y + 68, x + 8 : x + 62] = 100
            self.assertIsNone(self.choose(view))

    def test_random_noise_on_cover_does_not_prove_stamp_absence(self):
        scene = cv.GaussianBlur(self.refs["11"], (0, 0), 1.8)
        x, y = stamp_center(self.refs["11"], self.refs["11p"])
        scene[y + 20 : y + 56, x + 17 : x + 53] = np.random.default_rng(86).integers(
            70, 81, (36, 36), dtype=np.uint8
        )
        rows = rank(scene, self.refs, self.hits, self.panel)
        self.assertEqual(len(rows), 1)
        self.assertIsNone(rows[0]["candidate"])

    def test_flat_stamp_center_blocks_both_siblings(self):
        for key, position in [
            ("11s", (60, 460)),
            ("11p", stamp_center(self.refs["11"], self.refs["11p"])),
        ]:
            x, y = position
            for source in ("11", key):
                with self.subTest(source=source, position=position):
                    image = self.refs[source].copy()
                    image[y + 20 : y + 56, x + 17 : x + 53] = 75
                    self.assertIsNone(self.choose(image))
