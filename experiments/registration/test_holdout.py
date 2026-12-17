"""Reject partial evaluations and compare page-backed descriptors byte for byte."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import cv2 as cv
import numpy as np
from holdout import score
from probe import H, ReferenceStore, W, features


class HoldoutTest(unittest.TestCase):
    def test_separate_abstentions_misses_extras_and_conflicts(self):
        labels = {str(i): "x" for i in range(5)}
        runs = [
            {
                "frame": str(i),
                "rows": [{"candidate": k} for k in guesses],
                "ms": 1,
                "shortlist": ["x"],
                "fallback": False,
            }
            for i, guesses in enumerate([[], [None], ["x"], ["x", None], ["x", "y"]])
        ]
        panel = {"x": {"name": "One", "set": "abc"}}
        self.assertEqual(
            score(labels, panel, runs)["results"],
            {"miss": 1, "abstain": 1, "agreement": 1, "extra_rows": 1, "conflict": 1},
        )
        for bad in [runs[:-1], runs + [runs[0]]]:
            with self.assertRaises(ValueError):
                score(labels, panel, bad)

    def test_paged_vectors_and_source_invalidation(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            rng = np.random.default_rng(8)
            for pixels in (
                rng.integers(0, 256, (H, W), dtype=np.uint8),
                np.zeros((H, W), np.uint8),
            ):
                self.assertTrue(cv.imwrite(str(root / "a.jpg"), pixels))
                store = ReferenceStore(root, {"abc": {"id": "a"}}, root / "features")
                for expected, actual in zip(
                    features(store["abc"], 600), store.vectors("abc"), strict=True
                ):
                    np.testing.assert_array_equal(expected, actual)
                    self.assertTrue(actual.flags.c_contiguous)
            self.assertEqual(len(list((root / "features").glob("*.npy"))), 2)
