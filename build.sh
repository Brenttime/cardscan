#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
(cd frontend && npm run build)
rm -rf app.old
if [ -d app ]; then mv app app.old; fi
mv frontend/dist-scanlab app || { if [ -d app.old ]; then mv app.old app; fi; exit 1; }

# Serve the linked engine glue (vision A + identity B via the bridge) next to
# the app so the opt-in worker can dynamically import it. When the wasm build
# is absent the app still serves: the worker records the fallback instead of
# failing (frontend/src/engine/host/bridge.mjs).
if [ -f rust/wasm/pkg/cardscan_bridge.js ] && [ -f rust/wasm/pkg/cardscan_bridge_bg.wasm ]; then
  mkdir -p app/engine
  cp rust/wasm/pkg/cardscan_bridge.js rust/wasm/pkg/cardscan_bridge_bg.wasm app/engine/
fi
