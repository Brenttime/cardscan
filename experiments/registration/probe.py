"""Offline geometry experiment. Hypotheses only; never return printing proof."""

import argparse
import json
import time
from pathlib import Path

import cv2 as cv
import numpy as np

cv.setNumThreads(3)
cv.setRNGSeed(17)
from rank import rank

W, H = 360, 502
corners = np.array([[0, 0], [W, 0], [W, H], [0, H]], dtype=np.float32)


def features(img, limit):
    extractor = cv.SIFT_create(nfeatures=limit, contrastThreshold=0.025)
    points, vectors = extractor.detectAndCompute(img, None)
    if vectors is None:
        return np.empty((0, 2), np.float32), np.empty((0, 128), np.float32)
    return np.array([p.pt for p in points], dtype=np.float32), np.sqrt(
        vectors / (vectors.sum(axis=1, keepdims=True) + 1e-8)
    )


def register(target, candidates, query):
    matches = [
        (a.queryIdx, a.trainIdx)
        for a, b in candidates
        if a.distance < 0.78 * b.distance
    ]
    if len(matches) < 8:
        return
    src, dst = np.array(matches, dtype=np.int32).T
    mat, mask = cv.findHomography(query[src], target[dst], cv.RANSAC, 4)
    if mat is None or mask.sum() < 8:
        return
    inside = query[src[mask.ravel() > 0]]
    coverage = cv.contourArea(cv.convexHull(inside)) / (W * H)
    quad = cv.perspectiveTransform(corners[None], mat)[0]
    if (
        coverage < 0.07
        or not cv.isContourConvex(quad)
        or cv.contourArea(quad, oriented=True) < 15000
    ):
        return
    edges = quad - np.roll(quad, -1, axis=0)
    sides = np.linalg.norm(edges, axis=1)
    # Sparse correspondences can extrapolate a severely skewed face from
    # a small shared art patch. Require better support for that perspective.
    unit = edges / sides[:, None]
    cosines = (unit * np.roll(unit, 1, axis=0)).sum(axis=1)
    if mask.sum() < 16 and np.max(np.abs(cosines)) > 0.45:
        return
    if max(sides / np.roll(sides, 2)) > 1.4 or not 0.5 < sides[0] / sides[1] < 0.95:
        return
    return {
        "inliers": int(mask.sum()),
        "coverage": round(coverage, 3),
        "quad": quad.round(1).tolist(),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("cache", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("frames", type=Path, nargs="+")
    args = parser.parse_args()
    panel = json.loads((args.cache / "panel.json").read_text())
    refs = {}
    images = {}
    for k, v in panel.items():
        path = args.cache / (v["id"] + ".jpg")
        if not path.exists():
            raise FileNotFoundError(k)
        gray = cv.imread(str(path), cv.IMREAD_GRAYSCALE)
        images[k] = gray
        refs[k] = features(cv.resize(gray, (W, H), interpolation=cv.INTER_AREA), 600)
    print(len(refs), "references")
    results = []
    for path in args.frames:
        # A prior scene must not change the random search trees or RANSAC.
        cv.setRNGSeed(17)
        image = cv.imread(str(path), cv.IMREAD_GRAYSCALE)
        if image is None:
            raise ValueError(f"Unreadable frame: {path}")
        start = time.perf_counter()
        points, desc = features(
            cv.resize(image, None, fx=0.625, fy=0.625, interpolation=cv.INTER_AREA),
            9000,
        )
        points /= 0.625
        matcher = cv.FlannBasedMatcher({"algorithm": 1, "trees": 2}, {"checks": 16})
        hits = []
        if len(points) >= 8:
            matcher.add([desc])
            matcher.train()
            for k, (query, vectors) in refs.items():
                hit = register(points, matcher.knnMatch(vectors, k=2), query)
                if hit:
                    hits.append(dict(key=k, title=panel[k]["name"], **hit))
        hits.sort(key=lambda h: -h["inliers"])
        rows = rank(image, images, hits, panel)
        ms = round(1000 * (time.perf_counter() - start))
        print(path.name, ms, [r["candidate"] for r in rows])
        results.append({"frame": str(path), "ms": ms, "hits": hits, "rows": rows})
    args.output.write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
