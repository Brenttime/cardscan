"""Counterfactual footer diagnostic. Not a recognition or physical accuracy score."""

import argparse
import json
from pathlib import Path

import cv2 as cv
import numpy as np
from rank import compare, size


def probe(cache, run, frames):
    panel = json.loads((cache / "panel.json").read_text())

    def image(info):
        return cv.resize(cv.imread(str(cache / (info["id"] + ".jpg")), 0), size)

    scenes = json.loads(run.read_text())
    for i in frames:
        scene = scenes[i]
        obs = cv.imread(scene["frame"], 0)
        hit = scene["hits"][0]
        key = hit["key"]
        base = panel[key]
        reference = image(base)
        quad = np.asarray(hit["quad"], dtype=np.float32)

        def clears(ref, obs=obs, quad=quad):
            _, joint, num, code = compare(obs, ref, quad)
            return joint >= 0.89 and min(num, code) >= 0.85

        trials = accepted = 0
        for other in panel.values():
            if (
                other["set"] != base["set"]
                or other["num"] == base["num"]
                or other["frame"] != base["frame"]
            ):
                continue
            altered = reference.copy()
            altered[925:948, 32:130] = image(other)[925:948, 32:130]
            trials += 1
            accepted += int(clears(altered))
        print(
            json.dumps(
                {
                    "frame": i,
                    "key": key,
                    "original": clears(reference),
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
