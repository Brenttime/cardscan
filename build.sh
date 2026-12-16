#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
(cd frontend && npm run build)
rm -rf app.old
if [ -d app ]; then mv app app.old; fi
mv frontend/dist-scanlab app || { if [ -d app.old ]; then mv app.old app; fi; exit 1; }
