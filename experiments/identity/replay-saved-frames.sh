#!/bin/bash
# Runs the saved Brain frames the identity lane was asked about through the
# baseline JS reader (`shared/clientScan/pipeline.mjs` under Node, with
# onnxruntime-node standing in for the browser runtime).
#
# Nothing here is production: it is the read-only control, replaying images
# that already exist, so the identity lane can be compared against what the
# camera path actually produces instead of against a guess.
#
#   bash experiments/identity/replay-saved-frames.sh
#
# Requirements on the machine this runs against:
#   ~/scrybox-ci/i179-replay         the replay harness + node_modules
#   ~/scrybox-ci/i179-replay/assets  manifest, client index, rec + corner models
#   ~/scrybox-ci/lean10/dec15.jpg
#   ~/scrybox-ci/scanlab/page204358/captures/{multi,final}.jpg
set -euo pipefail
R=~/scrybox-ci/i179-replay
D=~/scrybox-ci/scanlab-b2
rm -rf "$D"; mkdir -p "$D/frames"
ln -s ~/scrybox-ci/lean10/dec15.jpg "$D/frames/dec15.jpg"
ln -s ~/scrybox-ci/scanlab/page204358/captures/multi.jpg "$D/frames/multi.jpg"
ln -s ~/scrybox-ci/scanlab/page204358/captures/final.jpg "$D/frames/final.jpg"
for mode in cold stream; do
  extra=""
  [ "$mode" = stream ] && extra="--stream --auto --guess"
  echo "== $mode"
  # shellcheck disable=SC2086
  (cd "$R" && node base/scripts/client-scan-replay.mjs assets "$D/frames" \
    --modules "$R/node_modules" $extra --json "$D/out-$mode.json") || true
done
node -e 'const j=require(process.env.HOME+"/scrybox-ci/scanlab-b2/out-cold.json");
for (const r of j.rows) console.log(r.frame, r.status, r.verdict, JSON.stringify(r.got ?? ""), JSON.stringify(r.title_raw ?? null).slice(0,120));'
