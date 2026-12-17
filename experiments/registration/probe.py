"""Offline geometry experiment. Hypotheses only; never return printing proof."""

import argparse
import json
import time
from itertools import combinations, pairwise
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
    # Repeated cards can tie for nearest. Require the whole leading set
    # to beat the next neighbor, and never count a local tie as copies.
    strict = []
    matches = []
    for neighbors in candidates:
        for n, (a, b) in enumerate(pairwise(neighbors), 1):
            if a.distance >= 0.78 * b.distance:
                continue
            if n == 1:
                strict.append((a.queryIdx, a.trainIdx))
            leading = neighbors[:n]
            # About one minimum-size card apart in frame coordinates.
            if all(
                np.linalg.norm(target[m.trainIdx] - target[p.trainIdx]) >= 120
                for m, p in combinations(leading, 2)
            ):
                matches.extend((m.queryIdx, m.trainIdx) for m in leading)
            break

    # Only use ambiguous matches if they support multiple valid outlines.
    if len(matches) >= 16 and len(matches) > len(strict):
        hits = list(fit_instances(target, matches, query))
        if len(hits) >= 2:
            return hits
    return list(fit_instances(target, strict, query))


def fit_instances(target, matches, query):
    if len(matches) < 8:
        return
    src, dst = np.array(matches, dtype=np.int32).T
    while len(src) >= 8:
        # Bound repeated fits on background matches after each copy is removed.
        mat, mask = cv.findHomography(
            query[src], target[dst], cv.RANSAC, 4, maxIters=300
        )
        if mat is None or mask.sum() < 8:
            return
        keep = mask.ravel() == 0
        hit = outline(mat, query[src[~keep]])
        if hit:
            yield hit
            # Peel this footprint, not the reference features: the same
            # feature can still support a different physical copy.
            quad = np.float32(hit["quad"])
            keep &= [
                cv.pointPolygonTest(quad, tuple(p), False) < 0 for p in target[dst]
            ]
        src, dst = src[keep], dst[keep]


def outline(mat, inside):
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
    if len(inside) < 16 and np.max(np.abs(cosines)) > 0.45:
        return
    if max(sides / np.roll(sides, 2)) > 1.4 or not 0.5 < sides[0] / sides[1] < 0.95:
        return
    return {
        "inliers": len(inside),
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
        scaled = cv.resize(image, None, fx=0.625, fy=0.625, interpolation=cv.INTER_AREA)
        # Maintain feature density on larger scenes instead of starving
        # weaker copies when other cards consume the global SIFT budget.
        points, desc = features(scaled, max(9000, scaled.size // 160))
        points /= 0.625
        matcher = cv.FlannBasedMatcher({"algorithm": 1, "trees": 2}, {"checks": 16})
        hits = []
        if len(points) >= 8:
            matcher.add([desc])
            matcher.train()
            for k, (query, vectors) in refs.items():
                for hit in register(points, matcher.knnMatch(vectors, k=5), query):
                    hits.append(dict(key=k, title=panel[k]["name"], **hit))
        hits.sort(key=lambda h: -h["inliers"])
        rows = rank(image, images, hits, panel)
        ms = round(1000 * (time.perf_counter() - start))
        print(path.name, ms, [r["candidate"] for r in rows])
        results.append({"frame": str(path), "ms": ms, "hits": hits, "rows": rows})
    args.output.write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
