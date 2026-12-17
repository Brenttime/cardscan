"""Rank plausible matches by print-line pixels, independently of feature count."""

import cv2 as cv
import numpy as np
from number_bank import NumberBank, inconsistent_digits

size = (720, 1004)
dest = np.array([[0, 0], [720, 0], [720, 1004], [0, 1004]], dtype=np.float32)


def digit_edges(sample, ref, x, y):
    """Require vertical stroke agreement at the already chosen footer offset."""

    def strokes(image):
        return cv.Sobel(cv.GaussianBlur(image, (3, 3), 0.75), cv.CV_32F, 1, 0)

    observed = strokes(sample)[y + 35 : y + 54, x + 29 : x + 106]
    expected = strokes(ref)[49:68, 43:120]
    # Cover both the left-aligned fraction and right-aligned rarity layout.
    # A strong common denominator must not compensate for missing strokes.
    for region in (slice(0, 33), slice(24, 77)):
        a, b = observed[:, region], expected[:, region]
        if (
            min(a.std(), b.std()) < 1
            or cv.matchTemplate(a, b, cv.TM_CCOEFF_NORMED)[0, 0] < 0.6
        ):
            return False
    return True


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
        if patch.std() < 3:
            return np.zeros((29, 29), np.float32)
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
    # A moving camera can smear the smaller row diagonally. Fit a single
    # line-spread kernel to BOTH lines, never sharpen the observed pixels.
    if 0.78 < best < 0.89 and max(num, code) > 0.89 and min(num, code) < 0.8:
        smooth = cv.GaussianBlur(base, (0, 0), 1.1)[10:, :230]
        for length in (8, 12, 16, 20):
            for slope in (-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75):
                dx, dy = length // 2, round(length * slope / 2)
                kernel = np.zeros((23, 23), np.float32)
                cv.line(kernel, (11 - dx, 11 - dy), (11 + dx, 11 + dy), 1)
                ref = cv.filter2D(smooth, -1, kernel / kernel.sum())
                a = score(ref, 54, 49, 68, 19)
                b = score(ref, 35, 68, 79, 19)
                _, quality, _, (x, y) = cv.minMaxLoc((a + b) * 0.5)
                if (
                    quality > best
                    and min(a[y, x], b[y, x]) > 0.85
                    and digit_edges(sample, ref, x, y)
                ):
                    best, num, code = quality, float(a[y, x]), float(b[y, x])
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


def art_consensus(view, ref):
    # Suppress broad illumination gradients and compare disjoint art tiles.
    def detail(image):
        gray = image.astype(np.float32)
        return gray - cv.GaussianBlur(gray, (0, 0), 3)

    obs = detail(view)
    expected = detail(ref)
    results = []
    for y in (33, 60, 87):
        for x in (21, 66, 111):
            patch = expected[y : y + 25, x : x + 43]
            window = obs[y - 4 : y + 29, x - 4 : x + 47]
            if min(window.std(), patch.std()) < 3:
                continue
            _, score, _, offset = cv.minMaxLoc(
                cv.matchTemplate(window, patch, cv.TM_CCOEFF_NORMED)
            )
            if score > 0.65:
                results.append((x, y, *offset))
    return any(
        sum(max(abs(u - a), abs(v - b)) <= 1 for _, _, u, v in results) >= 5
        for _, _, a, b in results
    )


def face_agrees(scene, reference, quad):
    # Repeated borders and rules text alone can fit a plausible homography.
    transform = cv.getPerspectiveTransform(quad, dest * 0.25)
    view = cv.warpPerspective(scene, transform, (180, 251))
    ref = cv.GaussianBlur(
        cv.resize(reference, (180, 251), interpolation=cv.INTER_AREA), (3, 3), 0.7
    )

    def correlation(x, y, w, h):
        patch = ref[y : y + h, x : x + w]
        if patch.std() < 3:
            return 0
        return cv.matchTemplate(
            view[y - 4 : y + h + 4, x - 4 : x + w + 4], patch, cv.TM_CCOEFF_NORMED
        ).max()

    # Never use artwork alone in place of the title.
    title = correlation(15, 12, 105, 16)
    if title <= 0.4:
        return False
    overall = correlation(21, 39, 135, 64)
    # Midrange global similarity can come from shared lighting alone.
    return overall > 0.80 or (
        (overall > 0.55 or title > 0.70) and art_consensus(view, ref)
    )


def retro(scene, reference, quad):
    transform = cv.getPerspectiveTransform(quad, dest)
    transform[0] -= 180 * transform[2]
    transform[1] -= 880 * transform[2]
    # Never extrapolate either region outside the camera image.
    bounds = cv.perspectiveTransform(
        np.array([[[26, 39], [338, 39], [338, 90], [26, 90]]], dtype=np.float32),
        np.linalg.inv(transform),
    )[0]
    if not np.all((bounds >= 2) & (bounds < np.array(scene.shape[::-1]) - 2)):
        return (0, 0, 0, 0)
    sample = cv.warpPerspective(scene, transform, (360, 110), flags=cv.INTER_CUBIC)
    base = cv.resize(reference, size, interpolation=cv.INTER_AREA)[880:990, 180:540]

    def high(img):
        img = img.astype(np.float32)
        return img - cv.GaussianBlur(img, (0, 0), 4)

    sample = high(sample)

    def response(sigma, dx, dy):
        ref = cv.GaussianBlur(base, (0, 0), sigma)
        ref = cv.warpAffine(
            ref, np.array([[1, 0, dx], [0, 1, dy]], dtype=np.float32), (360, 110)
        )
        ref = high(ref)

        def score(x, y, w, h):
            if ref[y : y + h, x : x + w].std() < 3:
                return np.zeros((31, 31), np.float32)
            return cv.matchTemplate(
                sample[y - 15 : y + h + 15, x - 15 : x + w + 15],
                ref[y : y + h, x : x + w],
                cv.TM_CCOEFF_NORMED,
            )

        number = score(289, 55, 33, 19)
        imprint = score(42, 55, 239, 19)
        _, best, _, (x, y) = cv.minMaxLoc((number + imprint) * 0.5)
        return best, float(number[y, x]), float(imprint[y, x])

    return (
        0,
        *max(
            response(s, z, a)
            for s in (0.9, 1.3, 1.8)
            for z in (0, 0.5)
            for a in (0, 0.5)
        ),
    )


def stamp_center(base, promo):
    diff = cv.absdiff(cv.resize(base, size), cv.resize(promo, size)).astype(np.float32)
    response = cv.boxFilter(diff, -1, (46, 62))
    _, strength, _, (x, y) = cv.minMaxLoc(response[400:490, 600:632])
    if strength < 12:
        return None
    return x + 600 - 35, y + 400 - 38


def emblem(scene, reference, quad, position, inset=0):
    # Date stamps and promo-pack symbols occupy opposite corners. Compare
    # texture as well as brightness so a flat obstruction cannot win.
    x, y = position
    transform = cv.getPerspectiveTransform(quad, dest)
    transform[0] -= (x - 12) * transform[2]
    transform[1] -= (y - 12) * transform[2]
    bounds = cv.perspectiveTransform(
        np.array([[[0, 0], [94, 0], [94, 100], [0, 100]]], dtype=np.float32),
        np.linalg.inv(transform),
    )[0]
    if not np.all((bounds >= 2) & (bounds < np.array(scene.shape[::-1]) - 2)):
        return (0.0, 0.0)
    region = cv.warpPerspective(scene, transform, (94, 100))
    # Isolate the core before filtering so the border cannot supply texture.
    # Faint artwork retains spatial structure; sensor noise on a cover does not.
    core = region[40:60, 37:57].astype(np.float32)
    signal = cv.GaussianBlur(core, (0, 0), 1.5).std()
    if signal < max(0.5, 0.4 * core.std()):
        return (0.0, 0.0)
    template = cv.resize(reference, size)[y - 12 : y + 88, x - 12 : x + 82]

    def detail(a):
        a = a.astype(np.float32)
        return a - cv.GaussianBlur(a, (0, 0), 12 if x > size[0] // 2 else 6)

    def match(a, b):
        pad = 12 + inset
        patch = b[pad:-pad, pad:-pad]
        if min(a[pad:-pad, pad:-pad].std(), patch.std()) < 1:
            return 0.0
        return float(
            cv.matchTemplate(
                a[inset : 100 - inset, inset : 94 - inset], patch, cv.TM_CCOEFF_NORMED
            ).max()
        )

    return (
        match(
            cv.GaussianBlur(region, (0, 0), 1.2), cv.GaussianBlur(template, (0, 0), 2.5)
        ),
        match(detail(region), detail(cv.GaussianBlur(template, (0, 0), 1.8))),
    )


def stamp_choice(scene, refs, quad, panel, rivals):
    # Only compare known siblings whose printed collector number is identical.
    positions = {"datestamped": (60, 460), "promopack": (580, 436)}
    categories = {}
    for row in rivals:
        info = panel[row["key"]]
        tags = set(info.get("promo_types", [])) & positions.keys()
        if len(tags) > 1:
            return None
        kind = next(iter(tags), None)
        if kind in categories:
            return None
        categories[kind] = row
    if None not in categories or len(categories) < 2:
        return None
    regular = panel[categories[None]["key"]]
    if any(
        panel[r["key"]]["name"] != regular["name"]
        or panel[r["key"]]["num"].rstrip("ps") != regular["num"]
        or panel[r["key"]]["set"] != "p" + regular["set"]
        for tag, r in categories.items()
        if tag
    ):
        return None
    chosen = None
    for tag, row in categories.items():
        if not tag:
            continue
        base = emblem(scene, refs[categories[None]["key"]], quad, positions[tag])
        promo = emblem(scene, refs[row["key"]], quad, positions[tag])

        def beats(a, b):
            return (
                a[0] >= 0.78
                and a[1] >= 0.48
                and a[0] > b[0]
                and a[1] > b[1]
                and sum(a) - sum(b) > 0.25
            )

        # The pack symbol can move above the type line. Locate its core
        # from sibling references, never by searching for a favorable scene fit.
        if tag == "promopack":
            regular_image = refs[categories[None]["key"]]
            promo_image = refs[row["key"]]
            position = stamp_center(regular_image, promo_image)
            if position is not None:
                local_base = emblem(scene, regular_image, quad, position, 12)
                local_promo = emblem(scene, promo_image, quad, position, 12)
                # Both the original neighborhood and the stamp itself must
                # contain texture and favor the same sibling in both channels.
                differences = [
                    a - b
                    for a, b in zip(base + local_base, promo + local_promo, strict=True)
                ]
                if not (min(differences) > 0 or max(differences) < 0):
                    return None
                if min(max(local_base), max(local_promo)) <= 0:
                    return None
                if not beats(base, promo) and not beats(promo, base):
                    base, promo = local_base, local_promo
        if beats(promo, base):
            if chosen:
                return None
            chosen = row
        elif not beats(base, promo):
            return None
    return chosen or categories[None]


def borrowed_support(hulls, outline):
    # A displaced outline is not another card if all of its correspondences
    # came from an existing face. Missing evidence must not hide a picker.
    return bool(hulls) and all(
        hull and all(cv.pointPolygonTest(outline, tuple(pt), True) >= -4 for pt in hull)
        for hull in hulls
    )


def rank(scene, refs, hits, panel, numbers=None):
    numbers = numbers or NumberBank(refs, panel)
    groups = []
    for hit in hits:
        quad = np.asarray(hit["quad"], dtype=np.float32)
        center = quad.mean(axis=0)
        radius = np.sqrt(cv.contourArea(quad)) * 0.25
        group = next(
            (g for g in groups if np.linalg.norm(g[0] - center) < radius), None
        )
        if group is None:
            group = (center, [], quad, [])
            groups.append(group)
        group[3].append(hit.get("support"))
        key = hit["key"]
        info = panel.get(key, {})
        frame = info.get("frame")
        if frame == "1997":
            # Modern retro frames print a centered copyright and number,
            # not the set code. This is a ranking signal only.
            scorer = retro
        else:
            scorer = compare

        def measure(outline, frame=frame, key=key, scorer=scorer):
            if frame not in (None, "1997", "2015") or not face_agrees(
                scene, refs[key], outline
            ):
                return (0, 0, 0, 0)
            return scorer(scene, refs[key], outline)

        stamp, total, num, code = measure(quad)
        # The most supported outline can also localize the footer of a rarer
        # variant. Transfer geometry only, never the other printing's score.
        if group[2] is not quad:
            other = measure(group[2])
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
    for center, options, outline, hulls in groups:
        options.sort(key=lambda opt: -opt["score"])
        first = options[0]
        # Reject an unsupported alternate outline nested inside an already
        # verified face. Retain isolated cards even with unreadable footers.
        if not first["score"] and any(
            other is not outline
            and any(o["score"] >= 0.89 for o in siblings)
            and (
                cv.intersectConvexConvex(outline, other)[0]
                > 0.90 * cv.contourArea(outline)
                or borrowed_support(hulls, other)
            )
            for _, siblings, other, _ in groups
        ):
            continue
        winner = None
        rivals = [o for o in options if first["score"] - o["score"] < 0.025]
        first_info = panel.get(first["key"], {})
        family = [
            o
            for o in options
            if o["title"] == first["title"]
            and panel.get(o["key"], {}).get("num", "").rstrip("ps")
            == first_info.get("num", "").rstrip("ps")
        ]
        # A failed geometric fit is not evidence that a promo is absent.
        base_set = first_info.get("set", "")
        if set(first_info.get("promo_types", [])) & {"datestamped", "promopack"}:
            base_set = base_set.removeprefix("p")
        siblings = {
            k
            for k, v in panel.items()
            if v.get("name") == first["title"]
            and v.get("num", "").rstrip("ps") == first_info.get("num", "").rstrip("ps")
            and (
                v.get("set") == base_set
                or (
                    v.get("set") == "p" + base_set
                    and set(v.get("promo_types", [])) & {"datestamped", "promopack"}
                )
            )
        }
        if any(
            set(panel[k].get("promo_types", [])) & {"datestamped", "promopack"}
            for k in siblings
        ) and not siblings.issubset({o["key"] for o in family}):
            winner = None
        elif len(family) > 1 and any(
            set(panel[o["key"]].get("promo_types", [])) & {"datestamped", "promopack"}
            for o in family
        ):
            if all(r in family for r in rivals):
                winner = stamp_choice(scene, refs, outline, panel, family)
        elif len(rivals) == 1:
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
        if (
            winner
            and panel.get(winner["key"], {}).get("frame") == "2015"
            and inconsistent_digits(scene, outline, refs[winner["key"]])
        ):
            winner = None
        if winner and numbers.contradicts(
            numbers.scores(scene, outline, winner["key"]), winner["key"]
        ):
            winner = None
        if winner and numbers.aligned_conflict(
            numbers.aligned_scores(scene, outline, winner["key"]), winner["key"]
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
