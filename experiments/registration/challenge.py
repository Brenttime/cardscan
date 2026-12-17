"""Counterfactual footer diagnostic. Not a recognition or physical accuracy score."""

import argparse
import json
from pathlib import Path

import cv2 as cv
import numpy as np
from number_bank import NumberBank, inconsistent_digits
from rank import compare, size


def probe(cache, run, frames):
    panel = json.loads((cache / "panel.json").read_text())

    def image(info):
        return cv.resize(cv.imread(str(cache / (info["id"] + ".jpg")), 0), size)

    class Images:
        def __getitem__(self, k):
            return image(panel[k])

    numbers = NumberBank(Images(), panel)
    scenes = json.loads(run.read_text())
    for i in frames:
        scene = scenes[i]
        obs = cv.imread(scene["frame"], 0)
        hit = scene["hits"][0]
        key = hit["key"]
        base = panel[key]
        if base.get("frame") != "2015":
            raise ValueError(f"Unsupported modern footer challenge: {key}")
        reference = image(base)
        quad = np.asarray(hit["quad"], dtype=np.float32)

        def clears(ref, obs=obs, quad=quad):
            _, joint, num, code = compare(obs, ref, quad)
            return joint >= 0.89 and min(num, code) >= 0.85

        scores = numbers.scores(obs, quad, key)
        missing = {k: v for k, v in scores.items() if panel[k]["num"] != base["num"]}
        aligned = numbers.aligned_scores(obs, quad, key)
        aligned_missing = {k: v for k, v in aligned.items() if k in missing}
        previous = previous_missing = 0
        trials = accepted = raw = absent = 0
        for donor, other in panel.items():
            if (
                other["set"] != base["set"]
                or other["num"] == base["num"]
                or other["frame"] != base["frame"]
            ):
                continue
            altered = reference.copy()
            altered[925:948, 32:130] = image(other)[925:948, 32:130]
            trials += 1
            if clears(altered):
                raw += 1
                if inconsistent_digits(obs, quad, altered):
                    continue
                if not numbers.contradicts(scores, donor):
                    previous += 1
                    accepted += int(not numbers.aligned_conflict(aligned, donor))
                if not numbers.contradicts(missing, donor):
                    previous_missing += 1
                    absent += int(not numbers.aligned_conflict(aligned_missing, donor))
        print(
            json.dumps(
                {
                    "frame": i,
                    "key": key,
                    "original": clears(reference)
                    and not numbers.contradicts(scores, key)
                    and not inconsistent_digits(obs, quad, reference)
                    and not numbers.aligned_conflict(aligned, key),
                    "previous": previous,
                    "previous_missing": previous_missing,
                    "before_veto": raw,
                    "without_original": absent,
                    "swaps": trials,
                    "cleared": accepted,
                }
            )
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("run", type=Path)
    parser.add_argument("frames", nargs="+", type=int)
    args = parser.parse_args()
    probe(args.cache, args.run, args.frames)
