"""Offline geometry experiment. Hypotheses only; never return printing proof."""

import argparse
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from itertools import combinations, pairwise
from pathlib import Path
from tempfile import NamedTemporaryFile

import cv2 as cv
import numpy as np

cv.setNumThreads(3)
cv.setRNGSeed(17)
from art_index import ArtIndex
from number_bank import NumberBank
from partial import TitleBank
from rank import rank

W, H = 360, 502
corners = np.array([[0, 0], [W, 0], [W, H], [0, H]], dtype=np.float32)


def features(img, limit):
    extractor = cv.SIFT_create(nfeatures=limit, contrastThreshold=0.025)
    points, vectors = extractor.detectAndCompute(img, None)
    if vectors is None or not len(points):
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
            # Preserve where this fit actually found support, not just the
            # much larger quadrilateral extrapolated from those matches.
            hit["support"] = cv.convexHull(target[dst[~keep]]).reshape(-1, 2).tolist()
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


class ReferenceStore:
    """Keep only a small decoded image set. Page descriptor files in per fit."""

    def __init__(self, cache, panel, feature_dir):
        self.paths = {key: cache / (info["id"] + ".jpg") for key, info in panel.items()}
        self.files = {}
        feature_dir.mkdir(parents=True, exist_ok=True)
        self.decode = lru_cache(maxsize=8)(self._decode)
        for key, path in self.paths.items():
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            dest = feature_dir / f"rootsift-v1-{cv.__version__}-{digest}.npy"
            if not dest.exists():
                gray = self.decode(key)
                xy, desc = features(
                    cv.resize(gray, (W, H), interpolation=cv.INTER_AREA), 600
                )
                # Place XY after the descriptor matrix to keep both C-contiguous.
                values = np.concatenate((desc.ravel(), xy.ravel()))
                with NamedTemporaryFile(dir=feature_dir, delete=False) as tmp:
                    np.save(tmp, values, allow_pickle=False)
                Path(tmp.name).replace(dest)
            self.files[key] = dest

    def _decode(self, key):
        image = cv.imread(str(self.paths[key]), cv.IMREAD_GRAYSCALE)
        if image is None:
            raise ValueError(f"Unreadable reference: {key}")
        return image

    def __getitem__(self, key):
        return self.decode(key)

    def vectors(self, key):
        values = np.load(self.files[key], mmap_mode="r", allow_pickle=False)
        if values.dtype != np.float32 or values.ndim != 1 or values.size % 130:
            raise ValueError(f"Invalid feature file: {key}")
        split = 128 * (values.size // 130)
        return values[split:].reshape(-1, 2), values[:split].reshape(-1, 128)


class PagedFeatures:
    def __init__(self, store):
        self.store = store

    def __iter__(self):
        return iter(self.store.paths)

    def __len__(self):
        return len(self.store.paths)

    def __getitem__(self, key):
        return self.store.vectors(key)

    def values(self):
        return (self[key] for key in self)


def fit_batch(points, matcher, refs, selected, panel):
    if len(points) < 8 or not selected:
        return []
    # Keep FLANN on the caller thread. Only independent geometric fits run
    # concurrently, and their results retain panel order for ties.
    with ThreadPoolExecutor(max_workers=3) as pool:
        jobs = [
            (k, pool.submit(register, points, matcher.knnMatch(vectors, k=5), query))
            for k in refs
            if k in selected
            for query, vectors in [refs[k]]
        ]
        return [
            dict(key=k, title=panel[k]["name"], **hit)
            for k, job in jobs
            for hit in job.result()
        ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("cache", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("frames", type=Path, nargs="+")
    parser.add_argument(
        "--indexed",
        action="store_true",
        help="Shortlist by artwork before full registration",
    )
    parser.add_argument(
        "--feature-dir",
        type=Path,
        help="Page exact reference features from this local directory",
    )
    parser.add_argument(
        "--partial-titles",
        action="store_true",
        help="Report exposed rear titles separately from printing candidates",
    )
    args = parser.parse_args()
    panel = json.loads((args.cache / "panel.json").read_text())
    if args.feature_dir:
        images = ReferenceStore(args.cache, panel, args.feature_dir)
        refs = PagedFeatures(images)
    else:
        refs = {}
        images = {}
        for k, v in panel.items():
            path = args.cache / (v["id"] + ".jpg")
            if not path.exists():
                raise FileNotFoundError(k)
            gray = cv.imread(str(path), cv.IMREAD_GRAYSCALE)
            images[k] = gray
            refs[k] = features(
                cv.resize(gray, (W, H), interpolation=cv.INTER_AREA), 600
            )
    print(len(refs), "references")
    numbers = NumberBank(images, panel)
    index = ArtIndex(refs, panel) if args.indexed else None
    rescue = ArtIndex(refs, panel, title_band=True) if index else None
    titles = TitleBank(images, panel) if args.partial_titles else None

    def detect(image, scale):
        scaled = (
            image
            if scale == 1
            else cv.resize(image, None, fx=scale, fy=scale, interpolation=cv.INTER_AREA)
        )
        # Maintain feature density on larger scenes instead of starving
        # weaker copies when other cards consume the global SIFT budget.
        points, desc = features(scaled, max(9000, scaled.size // 160))
        points /= scale
        matcher = cv.FlannBasedMatcher({"algorithm": 1, "trees": 2}, {"checks": 16})
        selected = index.select(desc) if index else set(refs)
        if len(points) >= 8:
            matcher.add([desc])
            matcher.train()
        hits = fit_batch(points, matcher, refs, selected, panel)
        hits.sort(key=lambda h: -h["inliers"])
        rows = rank(image, images, hits, panel, numbers)
        if rescue and (not rows or any(r["candidate"] is None for r in rows)):
            additional = rescue.select(desc) - selected
            if additional:
                hits.extend(fit_batch(points, matcher, refs, additional, panel))
                selected.update(additional)
                order = {k: i for i, k in enumerate(panel)}
                hits.sort(key=lambda h: (-h["inliers"], order[h["key"]]))
                rows = rank(image, images, hits, panel, numbers)
        fallback = False
        if (
            index
            and len(selected) < len(panel)
            and (not rows or any(r["candidate"] is None for r in rows))
        ):
            fallback = True
            hits.extend(fit_batch(points, matcher, refs, set(refs) - selected, panel))
            order = {k: i for i, k in enumerate(panel)}
            hits.sort(key=lambda h: (-h["inliers"], order[h["key"]]))
            rows = rank(image, images, hits, panel, numbers)
        return rows, hits, selected, fallback

    results = []
    for path in args.frames:
        # A prior scene must not change the random search trees or RANSAC.
        cv.setRNGSeed(17)
        image = cv.imread(str(path), cv.IMREAD_GRAYSCALE)
        if image is None:
            raise ValueError(f"Unreadable frame: {path}")
        start = time.perf_counter()
        rows, hits, selected, fallback = detect(image, 0.625)
        retried = max(image.shape) <= 800 and not any(r["candidate"] for r in rows)
        if retried:
            cv.setRNGSeed(17)
            retry, other, _, _ = detect(image, 1.0)
            if not rows or (
                len(rows) == len(retry) == 1
                and retry[0]["candidate"]
                and np.linalg.norm(np.subtract(rows[0]["center"], retry[0]["center"]))
                < 0.05 * min(image.shape)
            ):
                rows, hits = retry, other
        partials = []
        if titles and rows:
            quads = [
                np.asarray(h["quad"], dtype=np.float32)
                for h in hits
                if any(
                    row["candidate"] == h["key"]
                    and np.linalg.norm(np.mean(h["quad"], axis=0) - row["center"]) < 5
                    for row in rows
                )
            ]
            partials = titles.hints(image, quads)
        ms = round(1000 * (time.perf_counter() - start))
        print(path.name, ms, [r["candidate"] for r in rows])
        results.append(
            {
                "frame": str(path),
                "ms": ms,
                "shortlist": sorted(selected),
                "fallback": fallback,
                "hits": hits,
                "partial_titles": partials,
                "native_retry": retried,
                "rows": rows,
            }
        )
    args.output.write_text(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
