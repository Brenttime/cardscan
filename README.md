# Cardscan — Scrybox Scan Lab

Standalone Magic: The Gathering scanner and camera test harness. The browser detects cards, rectifies rotated regions and reads titles and printing evidence on device. There is no login, collection backend or server OCR. The tray is temporary. An unproven printing stays unresolved: the tray can show the actual camera crop until you choose a printing. This is not a claim of automatic identification of every variant.

## Run locally

Use Bash, Node.js 20.19+ or 22.12+, npm and Python 3.11+ with venv. From the repository root:

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
npm run setup
npm run build
python server.py
```

- [Scanner](http://127.0.0.1:5300/) — allow camera access, then use Auto or single capture.
- [Test harness](http://127.0.0.1:5300/lab/) — scanner, live diagnostics, snapshots, expected printings, timed trials, run history, chat and Rebuild. Rebuild compiles this checkout on the machine running the server. No SSH or second machine required.

Localhost is a secure camera context. For a phone, supply a trusted certificate for the server in `certs/cert.pem` and `certs/key.pem` and run `SCANLAB_TLS=1 SCANLAB_HOST=0.0.0.0 python server.py` on a trusted private network only. Set `SCANLAB_PORT` to override 5300. This is an unauthenticated development harness, including its run data and rebuild controls. Do not expose it publicly.

## Testing and data

Use **Start run** before a trial and **Stop run** when done. Enter one expected printing per line, e.g. `Demonic Consultation | slc 4`. Time to all titles and time to all exact printings are different: a picker does not count as an exact result. From another terminal with the same environment, use `python lab.py status`, `python lab.py tail` or `python lab.py report`.

Recognition runs locally, but the harness receives diagnostics and can save snapshots and run data under `workspace/`. Catalog metadata is served from a read-only public-card snapshot. Card images can load from Scryfall; prices are snapshot values. No private camera runs, certificates or collection databases are included. Keep your own captures outside the checkout or in the ignored workspace.

```sh
sha256sum -c SHA256SUMS
npm test
(cd frontend && npx playwright install chromium)
# Start a separate test instance in another terminal with the venv active:
# SCANLAB_PORT=18571 python server.py
npm run test:browser --prefix frontend
```

The browser suite controls worker responses for reproducible UI tests. For real recognition, `node perf10.cjs http://127.0.0.1:5300/lab/ /path/to/capture.jpg 3` runs a Linux Chromium replay. `tray-check.cjs` is a scene-specific regression for a private capture containing Field of the Dead and Ashnod's Altar; supply your own matching JPEG. Saved-frame timing is not physical phone performance.

## Layout

- `frontend/src/scanlab/`, `frontend/src/components/FastScanner.jsx`, `frontend/src/utils/`, `shared/clientScan/`: scanner UI, scene processing, OCR, printing selection and tests.
- `server.py`, `static/`, `lab.py`: standalone server, harness and run CLI.
- `snapshot/`: matched recognition models, dictionary, index and 104,527-printing catalog. `catalog.py` is an optional generator using external public data, not required at startup. Keep the index and catalog synchronized. ONNX Runtime WASM is staged from the npm lockfile during build.
- `scripts/client-scan-replay*`: offline replay tools and synthetic fixtures.

Source baseline: scanner `372c0981`, harness `211c303e`. The standalone packaging replaces the original host-specific build and paths. The source license is in `LICENSE`; third-party models, Scryfall data, artwork and Magic trademarks remain subject to their respective rights and terms.
