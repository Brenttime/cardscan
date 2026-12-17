import unittest

import cv2 as cv
import numpy as np
from number_bank import NumberBank
from rank import dest


class NumberBankTest(unittest.TestCase):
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
        bank = NumberBank(images, panel)
        scores = bank.scores(images["a"], dest, "b")
        self.assertEqual(set(scores), {"a", "b", "c"})
        self.assertTrue(bank.contradicts(scores, "b"))
        self.assertFalse(bank.contradicts(scores, "a"))
        self.assertFalse(bank.contradicts({"a": 0.4, "c": 0.99}, "a"))
        self.assertFalse(bank.contradicts({"a": 0.4, "b": 0.55}, "a"))
        self.assertFalse(bank.contradicts({}, "a"))
        self.assertEqual(bank.scores(images["a"], dest, "unknown"), {})
