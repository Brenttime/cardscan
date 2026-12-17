"""Rank plausible matches by print-line pixels, independently of feature count."""

import cv2 as cv
import numpy as np

size = (720, 1004)
dest = np.array([[0, 0], [720, 0], [720, 1004], [0, 1004]], dtype=np.float32)


def compare(scene, reference, quad):
    transform = cv.getPerspectiveTransform(np.array(quad, dtype=np.float32), dest)
    transform[1] -= 880 * transform[2]
    sample = cv.warpPerspective(scene, transform, (230, 124), flags=cv.INTER_CUBIC)
    bounds = cv.perspectiveTransform(
        np.array([[[20, 35], [150, 35], [150, 104], [20, 104]]], dtype=np.float32),
        np.linalg.inv(transform),
    )[0]
    if not np.all((bounds >= 2) & (bounds < np.array(scene.shape[::-1]) - 2)):
        return (0, 0, 0, 0)
    base = cv.resize(reference, size, interpolation=cv.INTER_AREA)[870:, :240]

    def score(ref, x, y, w, h):
        patch = ref[y : y + h, x : x + w]
        window = sample[y - 14 : y + h + 14, x - 14 : x + w + 14]
        m = cv.matchTemplate(window, patch, cv.TM_CCOEFF_NORMED)
        return m

    def response(sigma, zoom=1.0, dx=0.0, dy=0.0):
        ref = cv.GaussianBlur(base, (0, 0), sigma)[10:, :230]
        if zoom != 1 or dx or dy:
            move = cv.getRotationMatrix2D((80, 68), 0, zoom)
            move[:, 2] += (dx, dy)
            ref = cv.warpAffine(ref, move, (230, 124))
        number = score(ref, 54, 49, 68, 19)
        code = score(ref, 35, 68, 79, 19)
        _, best, _, (x, y) = cv.minMaxLoc((number + code) * 0.5)
        return best, float(number[y, x]), float(code[y, x])

    # A shared blur kernel and offset must explain both rows.
    best, num, code = max(response(sigma) for sigma in (1.25, 1.8, 2.5, 3.1))
    if 0.78 < best < 0.93:
        fits = [(best, num, code)]
        for z in (0.96, 0.98, 1.0, 1.02, 1.04):
            for x in (0.0, 0.5):
                for y in (0.0, 0.5):
                    fits.append(response(1.8, z, x, y))
        best, num, code = max(fits, key=lambda fit: (min(fit[1:]) >= 0.85, fit[0]))
    # Promo emblem area near the bottom-right of the illustration.
    M = cv.getPerspectiveTransform(np.array(quad, dtype=np.float32), dest * 0.5)
    M[0] -= 283 * M[2]
    M[1] -= 210 * M[2]
    region = cv.warpPerspective(scene, M, (49, 58))
    stamp = cv.GaussianBlur(cv.resize(reference, (360, 502)), (5, 5), 1.25)[
        215:263, 288:327
    ]
    similarity = (
        float(cv.matchTemplate(region, stamp, cv.TM_CCOEFF_NORMED).max())
        if region.std() > 7 and stamp.std() > 7
        else 0.0
    )
    return round(similarity, 3), round(best, 3), round(num, 3), round(code, 3)


def rank(scene, refs, hits, panel):
    groups = []
    for hit in hits:
        quad = np.asarray(hit["quad"], dtype=np.float32)
        center = quad.mean(axis=0)
        radius = np.sqrt(cv.contourArea(quad)) * 0.25
        group = next(
            (g for g in groups if np.linalg.norm(g[0] - center) < radius), None
        )
        if group is None:
            group = (center, [], quad)
            groups.append(group)
        key = hit["key"]
        stamp, total, num, code = compare(scene, refs[key], quad)
        # The most supported outline can also localize the footer of a rarer
        # variant. Transfer geometry only, never the other printing's score.
        if group[2] is not quad:
            other = compare(scene, refs[key], group[2])
            if other[1] > total:
                stamp, total, num, code = other
        group[1].append(
            {
                "key": key,
                "title": hit["title"],
                "score": total,
                "number": num,
                "code": code,
                "stamp": stamp,
            }
        )
    rows = []
    for center, options, _ in groups:
        options.sort(key=lambda opt: -opt["score"])
        first = options[0]
        winner = None
        rivals = [o for o in options if first["score"] - o["score"] < 0.025]
        if len(rivals) == 1:
            winner = first
        elif len({panel[o["key"]]["set"] for o in rivals}) == 1:
            # Identical set letters do not distinguish variants. Require a
            # strong number match and separation, not a catalog preference.
            a, b = sorted(rivals, key=lambda opt: -opt["number"])[:2]
            if a is first and a["number"] > 0.93 and a["number"] - b["number"] > 0.08:
                winner = a
        elif len(rivals) == 2 and any(
            "Promos" in panel[r["key"]]["set_name"] for r in rivals
        ):
            a, b = sorted(rivals, key=lambda r: -r["stamp"])
            if a["stamp"] > 0.82 and a["stamp"] - b["stamp"] > 0.14:
                winner = a
        if winner and (
            winner["score"] < 0.89 or min(winner["number"], winner["code"]) < 0.85
        ):
            winner = None
        rows.append(
            {
                "center": center.tolist(),
                "candidate": winner["key"] if winner else None,
                "options": options,
            }
        )
    return rows
