"""Use competing collector-number strokes as a veto, never as an identity."""

from functools import lru_cache

import cv2 as cv
import numpy as np


def normalize(rows):
    return rows / np.maximum(1, np.linalg.norm(rows, axis=1, keepdims=True))


def gradient(image):
    return cv.Sobel(cv.GaussianBlur(image, (3, 3), 0.7), cv.CV_32F, 1, 0)


class NumberBank:
    def __init__(self, refs, panel):
        self.panel = panel
        self.refs = refs
        self.templates = lru_cache(maxsize=4)(self._templates)

    def _templates(self, edition):
        keys = [
            k
            for k, v in self.panel.items()
            if v.get("frame") == "2015" and v.get("set") == edition and v.get("num")
        ]
        rows = []
        for k in keys:
            crop = cv.resize(self.refs[k], (720, 1004))[916:960, :140]
            for sigma in (1.0, 1.7, 2.4, 3.1):
                rows.append(
                    gradient(cv.GaussianBlur(crop, (0, 0), sigma))[
                        13:32, 43:119
                    ].flatten()
                )
        return keys, normalize(np.stack(rows))

    def scores(self, scene, quad, key):
        info = self.panel.get(key, {})
        if info.get("frame") != "2015" or not info.get("set") or not info.get("num"):
            return {}
        keys, bank = self.templates(info["set"])
        if len(keys) < 2:
            return {}
        dst = np.array([[0, -880], [720, -880], [720, 124], [0, 124]], dtype=np.float32)
        matrix = cv.getPerspectiveTransform(np.asarray(quad, dtype=np.float32), dst)
        crop = cv.warpPerspective(scene, matrix, (160, 124), flags=cv.INTER_CUBIC)
        patches = np.lib.stride_tricks.sliding_window_view(gradient(crop), (19, 76))[
            39:60, 35:52
        ].reshape(-1, bank.shape[1])
        values = (
            cv.gemm(normalize(patches), bank.T, 1, None, 0)
            .max(axis=0)
            .reshape(len(keys), -1)
            .max(axis=1)
        )
        return dict(zip(keys, values, strict=True))

    def contradicts(self, scores, key):
        if key not in scores:
            return False
        num = self.panel[key]["num"].rstrip("ps")
        rival = max(
            (
                score
                for k, score in scores.items()
                if self.panel[k]["num"].rstrip("ps") != num
            ),
            default=0.0,
        )
        return rival >= 0.88 and rival > scores[key] + 0.01
