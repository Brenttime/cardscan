"""Synthetic copy and footer regressions; no photo cache required."""

import unittest

import cv2 as cv
import numpy as np
from probe import register
from rank import art_consensus, borrowed_support, digit_edges, face_agrees, rank


class GlareTest(unittest.TestCase):
    def test_partial_glare_needs_both_title_and_consistent_art(self):
        rng = np.random.default_rng(131)
        ref = rng.integers(45, 170, (251, 180), dtype=np.uint8)
        quad = np.array([[0, 0], [180, 0], [180, 251], [0, 251]], dtype=np.float32)
        obs = cv.GaussianBlur(ref, (3, 3), 0.7)
        obs[31:116, 12:64] = 255
        self.assertTrue(face_agrees(obs, ref, quad))
        covered = obs.copy()
        covered[:31] = 128
        self.assertFalse(face_agrees(covered, ref, quad))
        obs[31:116] = rng.integers(45, 170, (85, 180), dtype=np.uint8)
        self.assertFalse(face_agrees(obs, ref, quad))
        self.assertFalse(art_consensus(np.full_like(ref, 127), ref))


class MotionDigits(unittest.TestCase):
    def test_common_suffix_cannot_mask_bad_leading_strokes(self):
        ref = np.zeros((124, 230), np.uint8)
        cv.putText(
            ref, "165/303", (43, 65), cv.FONT_HERSHEY_SIMPLEX, 0.52, 220, 1, cv.LINE_AA
        )
        for dx, dy in [(0, 0), (5, -4), (-6, 7)]:
            sample = cv.warpAffine(
                ref, np.float32([[1, 0, dx], [0, 1, dy]]), (230, 124)
            )
            self.assertTrue(digit_edges(sample, ref, 14 + dx, 14 + dy))
            for left, right in [(43, 76), (67, 120)]:
                altered = ref.copy()
                altered[48:69, left:right] = 255 - altered[48:69, left:right]
                self.assertFalse(digit_edges(sample, altered, 14 + dx, 14 + dy))
        self.assertFalse(digit_edges(np.zeros_like(ref), ref, 14, 14))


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

    def test_retro_requires_number_imprint_and_face(self):
        rng = np.random.default_rng(33)
        ref = cv.resize(rng.integers(256, size=(251, 180), dtype=np.uint8), (720, 1004))
        card = cv.GaussianBlur(ref, (0, 0), 1.3)
        hit = {
            "key": "retro",
            "title": "Example",
            "quad": [[0, 0], [720, 0], [720, 1004], [0, 1004]],
        }

        def identify(scene):
            return rank(scene, {"retro": ref}, [hit], {"retro": {"frame": "1997"}})[0][
                "candidate"
            ]

        self.assertEqual(identify(card), "retro")
        for y, x, h, w in [
            (928, 463, 35, 50),
            (928, 215, 35, 248),
            (145, 65, 285, 590),
            (32, 42, 95, 500),
        ]:
            with self.subTest(x=x, y=y):
                covered = card.copy()
                covered[y : y + h, x : x + w] = 0
                self.assertIsNone(identify(covered))

    def test_shared_support_requires_every_fit_inside(self):
        outline = np.array([[0, 0], [400, 0], [400, 600], [0, 600]], dtype=np.float32)
        interior = [[20, 40], [310, 120], [80, 550]]
        independent = [[415, 75], [640, 100], [740, 380]]
        self.assertTrue(borrowed_support([interior], outline))
        for hulls in (
            [],
            [None],
            [interior, None],
            [interior, independent],
            [interior + independent],
        ):
            self.assertFalse(borrowed_support(hulls, outline))

    def test_each_duplicate_has_its_own_observed_support(self):
        first, second = self.fit(self.first, self.second)
        outline = np.array(first["quad"], dtype=np.float32)
        self.assertTrue(borrowed_support([first["support"]], outline))
        self.assertFalse(borrowed_support([second["support"]], outline))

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
