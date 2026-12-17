"""Shortlisting must preserve print rivals, not count copies or prove identity."""

import unittest

import numpy as np
from art_index import ArtIndex


class ArtIndexTest(unittest.TestCase):
    def setUp(self):
        names = {"base": "A", "variant": "A", "other": "B"}
        panel = {key: {"name": name} for key, name in names.items()}
        xy = np.array(
            [(40, 70), (70, 110), (150, 147), (200, 200), (45, 475)], np.float32
        )
        self.vectors = np.eye(15, 128, dtype=np.float32)
        refs = {k: (xy, self.vectors[i * 5 : i * 5 + 5]) for i, k in enumerate(names)}
        self.index = ArtIndex(refs, panel)

    def test_all_siblings_and_no_unrelated_print(self):
        self.assertEqual(self.index.select(self.vectors[:4]), {"base", "variant"})
        self.assertEqual(
            self.index.select(self.vectors[[0, 1, 2, 5, 6, 7]]), {"base", "variant"}
        )

    def test_repeated_feature_and_footer_do_not_vote(self):
        self.assertEqual(self.index.select(self.vectors[[0, 0, 0, 0, 1, 2, 4]]), set())

    def test_multiple_titles_and_empty_input(self):
        self.assertEqual(self.index.select(self.vectors), {"base", "variant", "other"})
        self.assertEqual(
            self.index.select(self.vectors[:0]), {"base", "variant", "other"}
        )


if __name__ == "__main__":
    unittest.main()
