#!/bin/sh
# First boot builds the local Scryfall indexes into the data volume. Set
# CARDSCAN_REFRESH=1 to re-download them (new sets).
set -e
cd /app
if [ "${CARDSCAN_REFRESH:-0}" = "1" ] || [ ! -f data/oracle_index.json ]; then
  python update_oracle_data.py
fi
if [ "${CARDSCAN_REFRESH:-0}" = "1" ] || [ ! -f data/printing_index.json ]; then
  python update_printing_data.py
fi
exec python server.py "${PORT:-8321}" --host 0.0.0.0
