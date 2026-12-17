"""Diagnostic only: find an exposed title behind a registered foreground card."""

import cv2 as cv
import numpy as np


def gradient(image):
    return cv.Sobel(cv.GaussianBlur(image, (3, 3), 0.65), cv.CV_32F, 1, 0, ksize=3)


def normalize(a):
    return a / np.maximum(1, np.linalg.norm(a, axis=-1, keepdims=True))


def exposed_edges(image, quads):
    detector = cv.createLineSegmentDetector()
    for quad in quads:
        left, right = quad[:2]
        width = np.linalg.norm(right - left)
        if width < 120:
            continue
        u = (right - left) / width
        normal = np.array([-u[1], u[0]])
        corners = np.array(
            [
                left + width * (x * u + y * normal)
                for x in (-0.45, 1.45)
                for y in (-0.53, 0.02)
            ]
        )
        x0, y0 = np.maximum(0, np.floor(corners.min(axis=0)).astype(int))
        x1, y1 = np.minimum(image.shape[::-1], np.ceil(corners.max(axis=0)).astype(int))
        if min(x1 - x0, y1 - y0) < 24:
            continue
        lines = detector.detect(image[y0:y1, x0:x1])[0]
        if lines is None:
            continue
        lines = lines.reshape(-1, 2, 2) + np.float32([x0, y0])
        ends = (lines - left) / width
        dx = ends @ u
        dy = ends @ normal
        # A second, roughly aligned top edge must sit outside the foreground.
        valid = (
            (np.abs(dx.mean(axis=1) - 0.5) < 0.35)
            & (dy.max(axis=1) < -0.045)
            & (dy.min(axis=1) > -0.48)
            & (np.abs(dy[:, 1] - dy[:, 0]) < 0.32)
        )
        for line in lines[valid]:
            delta = line[1] - line[0]
            if 0.77 * width < np.linalg.norm(delta) < 1.12 * width:
                yield line if delta @ u > 0 else line[::-1]


class TitleBank:
    def __init__(self, images, panel):
        self.names = [v["name"] for v in panel.values()]
        self.bank = normalize(
            np.stack(
                [
                    gradient(
                        cv.resize(images[key], (160, 223), interpolation=cv.INTER_AREA)
                    )[11:21, 14:90].flatten()
                    for key in panel
                ]
            )
        )

    def match(self, image, edge):
        a, b = edge
        scores = []
        # Fit the flat portion of the top border between rounded corners.
        for w in (144, 148, 152, 156):
            x, y = (b - a) / w
            matrix = np.array(
                [[x, -y, a[0] - x * (160 - w) / 2], [y, x, a[1] - y * (160 - w) / 2]]
            )
            strip = cv.warpAffine(
                image, matrix, (120, 32), flags=cv.WARP_INVERSE_MAP | cv.INTER_LINEAR
            )
            patches = np.lib.stride_tricks.sliding_window_view(
                gradient(strip), (10, 76)
            )[7:16, 9:20].reshape(-1, 760)
            scores.append(
                cv.gemm(normalize(patches), self.bank.T, 1, None, 0).max(axis=0)
            )
        values = np.max(scores, axis=0)
        best = values.argmax()
        title = self.names[best]
        rival = max(
            (v for v, name in zip(values, self.names, strict=True) if name != title),
            default=1.0,
        )
        if values[best] >= 0.78 and values[best] - rival >= 0.15:
            return title
        return None

    def hints(self, image, quads):
        hints = []
        for edge in exposed_edges(image, quads):
            if any(
                np.linalg.norm(edge.mean(axis=0) - np.mean(h["edge"], axis=0))
                < np.linalg.norm(edge[1] - edge[0]) * 0.10
                for h in hints
            ):
                continue
            title = self.match(image, edge)
            if title:
                hints.append({"title": title, "edge": edge.tolist(), "candidate": None})
        return hints
