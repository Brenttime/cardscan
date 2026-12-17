"""Use competing collector-number strokes as a veto, never as an identity."""

from functools import lru_cache

import cv2 as cv
import numpy as np


def normalize(rows):
    return rows / np.maximum(1, np.linalg.norm(rows, axis=1, keepdims=True))


def gradient(image):
    return cv.Sobel(cv.GaussianBlur(image, (3, 3), 0.7), cv.CV_32F, 1, 0)


def blur_samples(base):
    for sigma in (1.0, 1.6, 2.2, 2.8, 3.4):
        yield cv.GaussianBlur(base, (0, 0), sigma), sigma, None
    smooth = cv.GaussianBlur(base, (0, 0), 1.1)
    for dx in range(0, 11, 2):
        for dy in range(-6, 7, 2):
            if not dx and dy <= 0:
                continue
            kernel = np.zeros((21, 21), np.float32)
            cv.line(kernel, (10 - dx, 10 - dy), (10 + dx, 10 + dy), 1)
            kernel = kernel / kernel.sum()
            yield cv.filter2D(smooth, -1, kernel), 1.1, kernel


def motion_conflict(observed, base):
    """Estimate smear on the set line alone. Never promote a weak imprint."""
    best = 0.78
    fit = None
    for sample, _, _ in blur_samples(base):
        expected = gradient(sample)
        patch = expected[68:87, 37:129]
        if patch.std() < 1:
            continue
        corr = cv.matchTemplate(observed[54:101, 23:143], patch, cv.TM_CCOEFF_NORMED)
        _, quality, _, (x, y) = cv.minMaxLoc(corr)
        if quality > best:
            best = quality
            fit = expected, x, y
    if fit is None:
        return False
    expected, x, y = fit
    window = observed[y + 33 : y + 56, x + 26 : x + 109]
    # Allow a small scale error before declaring a contradiction. Fit the
    # entire line at once; separate digit offsets would explain wrong numbers.
    strongest = 0.0
    for scale in (0.96, 0.98, 1.0, 1.02, 1.04):
        move = cv.getRotationMatrix2D((80, 60), 0, scale)
        patch = cv.warpAffine(expected, move, (170, 124))[49:68, 43:120]
        if patch.std() < 1:
            continue
        score = cv.matchTemplate(window, patch, cv.TM_CCOEFF_NORMED).max()
        strongest = max(strongest, float(score))
    return strongest < 0.75 or best - strongest > 0.08


def inconsistent_digits(obs, quad, reference):
    """Veto only: fit blur and translation on the independent set-code row."""
    dst = np.array([[0, -880], [720, -880], [720, 124], [0, 124]], dtype=np.float32)
    mat = cv.getPerspectiveTransform(np.asarray(quad, dtype=np.float32), dst)
    crop = cv.warpPerspective(obs, mat, (170, 124), flags=cv.INTER_CUBIC)
    base = cv.resize(reference, (720, 1004))[880:, :170]
    observed = gradient(crop)
    best = number = left = right = 0.0
    for sigma in (1.0, 1.8, 2.6, 3.2):
        expected = gradient(cv.GaussianBlur(base, (0, 0), sigma))
        patch = expected[68:87, 37:129]
        if patch.std() < 1:
            continue
        corr = cv.matchTemplate(observed[54:101, 23:143], patch, cv.TM_CCOEFF_NORMED)
        _, quality, _, (x, y) = cv.minMaxLoc(corr)
        if quality > best:
            best = quality
            # Allow two pixels of local drift but never refit blur on the digits.
            window = observed[y + 33 : y + 56, x + 27 : x + 108]
            number = cv.matchTemplate(
                window, expected[49:68, 43:120], cv.TM_CCOEFF_NORMED
            ).max()
            # A common denominator or rarity letter can dominate the full row.
            # Check each layout's digit region only when the anchor is strong.
            left = cv.matchTemplate(
                window[:, :43], expected[49:68, 43:82], cv.TM_CCOEFF_NORMED
            ).max()
            right = cv.matchTemplate(
                window[:, 23:], expected[49:68, 66:120], cv.TM_CCOEFF_NORMED
            ).max()
    return bool(
        (best > 0.78 and best - number > 0.12)
        or (best > 0.85 and best - min(left, right) > 0.15)
    ) or motion_conflict(observed, base)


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
        crops = {}
        for k in keys:
            crops[k] = cv.resize(self.refs[k], (720, 1004))[880:, :170].copy()
            crop = crops[k][36:80, :140]
            for sigma in (1.0, 1.7, 2.4, 3.1):
                rows.append(
                    gradient(cv.GaussianBlur(crop, (0, 0), sigma))[
                        13:32, 43:119
                    ].flatten()
                )
        return keys, normalize(np.stack(rows)), crops

    def scores(self, scene, quad, key):
        info = self.panel.get(key, {})
        if info.get("frame") != "2015" or not info.get("set") or not info.get("num"):
            return {}
        keys, bank, _ = self.templates(info["set"])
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

    def aligned_scores(self, scene, quad, key):
        """Compare all rivals under the same blur estimated from the set alone."""
        info = self.panel.get(key, {})
        if info.get("frame") != "2015" or not info.get("set") or not info.get("num"):
            return {}
        keys, _, crops = self.templates(info["set"])
        if len(keys) < 2:
            return {}
        dst = np.array([[0, -880], [720, -880], [720, 124], [0, 124]], dtype=np.float32)
        matrix = cv.getPerspectiveTransform(np.asarray(quad, dtype=np.float32), dst)
        obs = gradient(
            cv.warpPerspective(scene, matrix, (170, 124), flags=cv.INTER_CUBIC)
        )
        # Exclude all collector pixels before convolution, including the halo.
        anchor = crops[key].copy()
        anchor[:68] = anchor[68]
        best = 0.78
        fit = None
        for sample, sigma, kernel in blur_samples(anchor):
            patch = gradient(sample)[70:87, 37:129]
            if patch.std() < 1:
                continue
            corr = cv.matchTemplate(obs[56:101, 23:143], patch, cv.TM_CCOEFF_NORMED)
            _, value, _, (x, y) = cv.minMaxLoc(corr)
            if value > best:
                best = value
                fit = (sigma, kernel, x, y)
        if fit is None:
            return {}
        sigma, kernel, x, y = fit
        window = obs[y + 33 : y + 56, x + 26 : x + 109]
        moves = [
            cv.getRotationMatrix2D((80, 60), 0, z)
            for z in (0.96, 0.98, 1.0, 1.02, 1.04)
        ]
        scores = {}
        for k, crop in crops.items():
            sample = cv.GaussianBlur(crop, (0, 0), sigma)
            if kernel is not None:
                sample = cv.filter2D(sample, -1, kernel)
            strokes = gradient(sample)
            scores[k] = max(
                float(
                    cv.matchTemplate(
                        window,
                        cv.warpAffine(strokes, m, (170, 124))[49:68, 43:120],
                        cv.TM_CCOEFF_NORMED,
                    ).max()
                )
                for m in moves
            )
        return scores

    def aligned_conflict(self, scores, key):
        return self.contradicts(scores, key, minimum=0.84, margin=0.015)

    def contradicts(self, scores, key, *, minimum=0.88, margin=0.01):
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
        return rival >= minimum and rival > scores[key] + margin
