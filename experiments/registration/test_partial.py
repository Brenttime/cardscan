import unittest

import numpy as np
from partial import TitleBank


class PartialTitleTest(unittest.TestCase):
    def test_exposed_title_is_never_a_printing(self):
        rng = np.random.default_rng(45)
        panel = {"a": {"name": "A"}, "b": {"name": "B"}, "c": {"name": "A"}}
        images = {k: rng.integers(0, 256, (223, 160), dtype=np.uint8) for k in panel}
        images["c"] = images["a"].copy()
        edge = np.array([[4, 0], [156, 0]], dtype=np.float32)
        bank = TitleBank(images, panel)
        self.assertEqual(bank.match(images["a"], edge), "A")
        self.assertIsNone(bank.match(np.zeros_like(images["a"]), edge))
        self.assertIsNone(
            bank.match(rng.integers(0, 256, (223, 160), dtype=np.uint8), edge)
        )
        panel["c"]["name"] = "C"
        self.assertIsNone(TitleBank(images, panel).match(images["a"], edge))
