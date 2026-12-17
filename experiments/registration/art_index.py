"""Shortlist titles using artwork only. Never choose a printing here."""

from collections import Counter

import cv2 as cv
import numpy as np


class ArtIndex:
    def __init__(self, refs, panel, *, title_band=False):
        self.title_band = title_band
        self.keys = list(refs)
        self.titles = [panel[k]["name"] for k in self.keys]
        samples = []
        owners = []
        for i, (xy, descriptors) in enumerate(refs.values()):
            x, y = xy.T
            art = descriptors[(x > 20) & (x < 340) & (y > 50) & (y < 245)][:128]
            if title_band:
                art = descriptors[(x > 20) & (x < 300) & (y > 17) & (y < 60)][:128]
            samples.append(art)
            owners.extend([i] * len(art))
        self.owners = np.asarray(owners, dtype=np.int32)
        self.tree = None
        if owners:
            cv.setRNGSeed(17)
            self.samples = np.concatenate(samples)
            self.tree = cv.flann_Index(self.samples, {"algorithm": 1, "trees": 3})

    def select(self, descriptors):
        if self.tree is None or not len(descriptors):
            return set(self.keys)
        neighbors, squared = self.tree.knnSearch(descriptors, 1, params={"checks": 24})
        # A texture repeated many times in a scene gets only one vote per
        # reference feature. Count the best printing separately from totals.
        distinct = np.unique(neighbors[squared < (0.11 if self.title_band else 0.083)])
        counts = np.bincount(self.owners[distinct], minlength=len(self.keys))
        totals = Counter()
        for title, count in zip(self.titles, counts, strict=True):
            totals[title] += int(count)
        chosen = {
            title
            for title, count in zip(self.titles, counts, strict=True)
            if count >= 4 or totals[title] >= 6
        }
        if self.title_band:
            # Shared frame decorations are common. Require distinct title
            # features from a single printing, then retain every sibling.
            chosen = {
                title
                for title, count in zip(self.titles, counts, strict=True)
                if count >= 5
            }
        return {
            k
            for k, title in zip(self.keys, self.titles, strict=True)
            if title in chosen
        }
