#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export SCAN_REC="$PWD/snapshot/$(node -p "require('./snapshot/manifest.json').rec")"
export SCAN_INDEX_GZ="$PWD/snapshot/$(node -p "require('./snapshot/manifest.json').index")"
export SCAN_THREADS=4
cd frontend
npm test
SCAN_THREADS=1 node --test src/scanlab/recognizer.test.mjs
