import unittest

import cv2 as cv
import numpy as np
from number_bank import NumberBank, gradient, inconsistent_digits, motion_conflict
from rank import dest


class NumberBankTest(unittest.TestCase):
    def test_code_anchored_veto_requires_no_other_references(self):
        image = np.zeros((1004, 720), np.uint8)
        for line, y in [("123/303", 944), ("SET EN", 964)]:
            cv.putText(
                image, line, (44, y), cv.FONT_HERSHEY_SIMPLEX, 0.55, 235, 1, cv.LINE_AA
            )
        observed = cv.GaussianBlur(image, (0, 0), 1.8)
        altered = image.copy()
        altered[925:948, 32:130] = 0
        cv.putText(
            altered,
            "908/303",
            (44, 944),
            cv.FONT_HERSHEY_SIMPLEX,
            0.55,
            235,
            1,
            cv.LINE_AA,
        )
        self.assertFalse(inconsistent_digits(observed, dest, image))
        self.assertTrue(inconsistent_digits(observed, dest, altered))
        self.assertFalse(inconsistent_digits(np.zeros_like(image), dest, altered))

    def test_directional_fit_never_turns_flat_anchor_into_evidence(self):
        rng = np.random.default_rng(873)
        ref = np.zeros((124, 170), np.uint8)
        ref[49:67, 43:120] = rng.integers(0, 255, (18, 77), dtype=np.uint8)
        ref[69:86, 37:129] = rng.integers(0, 255, (17, 92), dtype=np.uint8)
        kernel = np.zeros((21, 21), np.float32)
        cv.line(kernel, (4, 12), (16, 8), 1)
        observed = gradient(
            cv.filter2D(cv.GaussianBlur(ref, (0, 0), 1.1), -1, kernel / kernel.sum())
        )
        self.assertFalse(motion_conflict(observed, ref))
        ref[49:67, 43:120] = rng.integers(0, 255, (18, 77), dtype=np.uint8)
        self.assertTrue(motion_conflict(observed, ref))
        self.assertFalse(motion_conflict(observed, np.zeros_like(ref)))

    def test_veto_only_different_strong_number_in_same_set(self):
        panel = {
            k: {"set": s, "num": n, "frame": "2015"}
            for k, s, n in [
                ("a", "X", "35"),
                ("b", "X", "81"),
                ("c", "X", "35p"),
                ("d", "Y", "19"),
            ]
        }
        images = {}
        for k, info in panel.items():
            image = np.zeros((1004, 720), np.uint8)
            cv.putText(
                image,
                info["num"].zfill(3) + "/303",
                (44, 944),
                cv.FONT_HERSHEY_SIMPLEX,
                0.55,
                235,
                1,
                cv.LINE_AA,
            )
            images[k] = image
        for image in images.values():
            cv.putText(
                image,
                "SET EN",
                (44, 964),
                cv.FONT_HERSHEY_SIMPLEX,
                0.55,
                235,
                1,
                cv.LINE_AA,
            )
        bank = NumberBank(images, panel)
        observed = cv.GaussianBlur(images["a"], (0, 0), 1.6)
        aligned = bank.aligned_scores(observed, dest, "a")
        self.assertEqual(set(aligned), {"a", "b", "c"})
        self.assertEqual(aligned, bank.aligned_scores(observed, dest, "b"))
        self.assertFalse(bank.aligned_conflict(aligned, "a"))
        self.assertTrue(bank.aligned_conflict(aligned, "b"))
        self.assertEqual(bank.aligned_scores(np.zeros_like(observed), dest, "b"), {})
        scores = bank.scores(images["a"], dest, "b")
        self.assertEqual(set(scores), {"a", "b", "c"})
        self.assertTrue(bank.contradicts(scores, "b"))
        self.assertFalse(bank.contradicts(scores, "a"))
        self.assertFalse(bank.contradicts({"a": 0.4, "c": 0.99}, "a"))
        self.assertFalse(bank.contradicts({"a": 0.4, "b": 0.55}, "a"))
        self.assertFalse(bank.contradicts({}, "a"))
        self.assertEqual(bank.scores(images["a"], dest, "unknown"), {})
