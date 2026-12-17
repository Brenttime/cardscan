"""Synthetic copy and footer regressions; no photo cache required."""

import unittest

import cv2 as cv
import numpy as np
from probe import register
from rank import rank


class RepeatedCards(unittest.TestCase):
    def setUp(self):
        self.query = np.float32(
            [(x, y) for x in (40, 160, 300) for y in (50, 220, 390)]
        )
        self.first = self.query * 2 + (40, 30)
        self.second = self.query[:, ::-1] * (-2, 2) + (1803, 380)

    def fit(self, *copies):
        # Each reference descriptor has an equally good match on every copy.
        vectors = np.eye(len(self.query), dtype=np.float32)
        desc = np.tile(vectors, (len(copies), 1))
        candidates = cv.BFMatcher().knnMatch(vectors, desc, k=5)
        return register(np.vstack(copies).astype(np.float32), candidates, self.query)

    def test_single_and_local_ties(self):
        self.assertEqual(len(self.fit(self.first)), 1)
        self.assertEqual(self.fit(self.first, self.first + 2), [])

    def test_rotated_copy_needs_its_own_footer(self):
        hits = self.fit(self.first, self.second)
        self.assertEqual(len(hits), 2)
        reference = np.random.default_rng(17).integers(
            256, size=(1004, 720), dtype=np.uint8
        )
        card = cv.GaussianBlur(reference, (0, 0), 1.8)
        scene = np.zeros((1150, 1850), np.uint8)
        scene[30:1034, 40:760] = card
        for hit in hits:
            hit.update(key="card", title="Card")
        for covered in (False, True):
            with self.subTest(covered=covered):
                if covered:
                    card[880:] = 0
                scene[380:1100, 800:1804] = cv.rotate(card, cv.ROTATE_90_CLOCKWISE)
                rows = rank(scene, {"card": reference}, hits, {})
                rows.sort(key=lambda row: row["center"][0])
                self.assertEqual(
                    [row["candidate"] for row in rows],
                    ["card", None if covered else "card"],
                )


if __name__ == "__main__":
    unittest.main()
