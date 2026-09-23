# cardscan — fast, source-independent MTG card scanner

A local web app where the browser owns the camera through `getUserMedia()`.
The user grants permission and selects a camera in the page; captured frames
are sent to the local recognition backend. Place a card in view and hit
**Scan** (or use browser auto-scan) to identify it against a local Scryfall index and record the result
in scan history. The target is sub-second recognition, but whole scenes can
exceed that budget. The UI measures actual scene capture-to-results latency
and reports unresolved titles separately from exact printings.

See [REVIEW.md](REVIEW.md) for measured improvements, test commands, and known
failure scenes. A passing single-card test is not proof of whole-scene speed.

```
http://127.0.0.1:8321
```

## Quick start

Run `setup.bat` once, then double-click `server.bat`. The isolated `.venv`
contains the resident PP-OCRv6 engine and all runtime dependencies. On a fresh
clone, setup downloads Scryfall's Oracle and Default Cards bulk files and builds
the local indexes; this needs an internet connection and may take several
minutes. These bulk files, generated indexes, cached art, captures, and your
scan history stay local and are not committed to Git. The small saved camera
scenes and reference images under `tests/` **are** included for reproducible
regression tests. Then open http://127.0.0.1:8321 and allow camera access when
the browser asks.

- **Live view** — a browser `<video>` sourced from the camera permission API,
  with camera selection available directly under the preview. A bounded,
  color-coded scanner log below the controls shows camera lifecycle, detection
  boxes, focus, OCR reads, retries, exact matches, and stage timings.
- **Scan** — captures the current browser-video frame, finds and crops the card,
  reads its title and footer with resident PP-OCRv6, then resolves the exact
  set/collector printing from 101,971 local physical-print records. Canonical,
  printed, and Universes Beyond flavor names are searchable.
- **Scan scene** — detects up to eight non-overlapping complete cards in an
  overview, including saturated borderless/full-art treatments and cards
  rotated by as much as 75°, draws numbered polygon
  overlays, and scans each eligible card from an upright native-resolution
  perspective warp. This preserves tiny footer text without uploading a
  complete 4K frame. Scene titles and collector strips are submitted in one
  batch and recognized in model batches rather than five independent HTTP/OCR
  pipelines. If an ambiguous footer remains unreadable, a bounded
  title-specific comparison against cached official printing images can prove
  the exact artwork/frame; uniquely printed flavor titles (for example Squall
  Leonhart) resolve directly to their canonical card and printing. Strict
  score, margin, and near-duplicate-reference gates prevent guessing.
  Blurry, clipped, glare-heavy, and unresolved cards are explained in the log.
- **Scan photo** — uploads an existing image; on a phone it can open the rear
  camera. It uses the same detector and exact-printing identifier.
- **Auto-scan** — uses the same frozen-frame overview and batch pipeline as
  Scene mode. Position-aware artwork signatures suppress stationary matches
  and tolerate small detector shifts. Only one updated browser tab can own
  Auto at a time; stop it in that tab before transferring control.
- **Scene summary** — separates detected card regions, attempted cards, titles
  read, exact printings, and measured capture-to-results time. Detection is not
  the same as exact printing recognition. Backend title/footer timings are separate;
  a tiny per-card finalization time is not labeled as full recognition latency.
- **Scan history** — one entry per exact physical printing with scan counts.
  A title read is accepted without footer text only when it maps to exactly
  one physical printing in the complete local index; otherwise set/collector
  evidence is mandatory. Every entry has an **×**
  control; the header can clear all history or export it as
  a UTF-8 CSV for spreadsheet and collection workflows.

## How it works

1. `navigator.mediaDevices.getUserMedia()` gives the browser a camera stream.
   The server does not open DirectShow or run ffmpeg by default. Scene/Auto
   freezes one native frame, sends its downsampled overview (at most 2560 px)
   to `/api/detect-cards`, then crops from that SAME frozen frame and sends one
   `/api/scan-scene` batch. The legacy single-card button uses `/api/scan-image`.
   Recognition stays on this machine; reference artwork may be fetched from
   Scryfall. Test scripts use temporary history rather than the user's history.
2. The source-independent detector downsamples any resolution to a bounded
   analysis plane and uses frame-relative size gates—there is no fixed scan
   zone, camera position, mount scale, or 4K-only geometry. The analysis plane
   is percentile-normalized before segmentation, so moving the camera cannot
   invalidate detection merely by changing exposure. Candidates come from the
   dark card silhouette and bright banner/art/text regions. Complete rectangular
   faces found at several contrast levels take precedence over interior guesses.
   Dark-border contours and unclosed edges recover smaller cards on mixed
   wood/playmat surfaces; a narrower hue mask keeps red cards separate from wood.
   Four-connected regions are extracted by OpenCV on the bounded plane, avoiding a heavier
   full SciPy runtime. When a distant card's fine border gaps blur together, a near-card-aspect bright face is
   also promoted as a geometry hypothesis. Candidate provenance and
   banner-edge validation prevent a white holder pocket from winning merely
   because it covers more area. Identity requires either title plus footer OCR
   or a title that has exactly one indexed physical printing.
3. Focus = Laplacian variance inside the detected card box. In focus ≈ 200–310
   on this setup; out of focus ≤ ~120.
4. On scan: newest frame → detect → rectify rotated/stacked card geometry →
   read title plus collector/set footer with PP-OCRv6 → search normalized
   titles with RapidFuzz → resolve exact local `set:collector` printing.
   Footer windows run in stages and stop as soon as one exact identity is
   proven. If an interior-derived box contains the title but truncates the
   footer, geometry-relative card hypotheses expand from that detected box;
   no camera coordinates are encoded, and only exact printing validation can
   accept a hypothesis. Titles with one physical printing stop immediately;
   ambiguous titles require collector/set evidence. The model stays resident; no full-page
   text detector or per-scan process
   startup is used. The batch recognizer receives BGR pixels as required by
   RapidOCR, and the diagnostic crop is encoded without costly enhancement.
5. History keys exact scans by Scryfall printing ID, so two printings of the
   same card can retain different artwork. A transient fingerprint of the
   artwork region suppresses repeated auto-scans of a stationary card but
   never assigns an identity. Whole-card fingerprints were rejected because
   shared MTG frames made unrelated cards look too similar. A weak read is not
   shown, saved, or retained as a capture. The index filters paper/non-digital
   cards before title indexing, so tokens, emblems, front cards, art-card
   inserts, and digital-only records cannot overwrite real cards.

### Focus note

The browser controls camera acquisition but the INS-2 still exposes no
software focus trigger. Autofocus remains hardware-controlled. If its image is
soft, nudge the card or use the camera's AF control. Auto-scan skips known
stationary cards and retries unresolved reads; it cannot recover text hidden
by severe glare, blur, or an obstructing card.

## Files

```
server.py                web app and sub-second scan pipeline
server.bat               isolated-environment web-app launcher
setup.bat                creates .venv and verifies the local index
index.html               demo UI
build_oracle_index.py    physical-card/face-safe title index builder
update_oracle_data.py    downloads current Scryfall Oracle bulk data
build_printing_index.py  exact set/collector printing index builder
update_printing_data.py  downloads Scryfall Default Cards bulk data
requirements.txt         reproducible Python runtime dependencies
cardscan.py / .bat       standalone capture-only CLI
data/oracle_index.json   full physical card-face build artifact
data/oracle_titles.json  compact runtime title-membership index
data/printing_index.json 101,971 exact physical printings
history/history.json     exact-printing scan history and counts
out/                     successful camera/upload crops
tests/regression.py      legacy detector/OCR regressions
tests/test_scene_pipeline.py  real overview-to-batch identity and HTTP tests
tests/test_desk_detection.py  seven/eight-card detection and geometry tests
tests/replay_scenes.py   repeatable scene accuracy/latency reports
tests/browser_scene.cjs  Chromium camera-freeze/timing/concurrency tests
```

## Mobile or another camera

The detector and OCR pipeline do not depend on the INSWAN camera. The browser
camera selector can use an integrated webcam, USB camera, or phone camera.
**Scan photo** remains available for existing images.

To open the UI from another device on a trusted local network:

```bat
python server.py 8321 --host 0.0.0.0
```

Browser camera APIs require a secure context: `http://127.0.0.1` and
`http://localhost` work locally, while a phone using a LAN IP requires HTTPS.
Windows Firewall may ask for permission. The app has no authentication, so do
not expose it directly to the public internet. Legacy server-owned DirectShow
capture remains available only with `--server-camera`.

## Regression test

```bat
python tests\regression.py
```

The local fixtures cover the white-holder false positive, native
4K camera scenes, Bruenor, Cryogen Relic, dark-art Mole Man, and the Syr Gwyn
auto-suppression regression. The legacy suite checks individual scan times;
the new scene replay reports complete scene times and exact identity coverage.
The current suite includes native-4K cards rotated by 11° and an offset card
stack and browser-edge cards. Exact-print scans remain under the 900 ms
limit. Unique-printing titles in the current two-card scene resolve in roughly
35–45 ms per card; the broader suite completes exact-print scans in roughly 80–250 ms
locally, including shifted stacks, low-contrast Saga frames, a card made
smaller and darker by physically repositioning the camera, and a distant card
occupying only about 335 × 467 pixels in a 2560 × 2069 browser frame. The
current **The Misty Mountains Cold, HOB #104** fixture now selects the full card rather
than its narrow Saga art column, while **The Eagles Are Coming!, HOB #12**
recovers a footer truncated by an interior-derived box.

The runtime loads the compact title list and interns repeated strings in the
printing index. On this machine that reduced the initialized server working
set from about 570 MB to about 370–400 MB; OpenCV component statistics and
prefix-indexed set-code lookup also reduce work on every scan.

## CLI scanner (cardscan.py)

```bat
cardscan.bat              :: live mode: HUD + SPACE to save
python cardscan.py --once :: wait for card + settled focus, save one, exit
python cardscan.py --auto :: hands-free; saves every card you set down
```

For an opt-in one-shot native ROI diagnostic, set `CARDSCAN_DEBUG_BATCH_PATH`
to a local JSON path before starting the server. The next scene batch writes
its image payload there; subsequent batches are not captured. This is disabled
in normal launches and should only be enabled while investigating a scene.

## Notes

- Card must be right-side-up, else text reads mirrored. To flip the camera's
  image orientation without moving the card: on the INS-2 hold both
  brightness buttons; on the INS-3 long-press the AF button.
- RapidOCR PP-OCRv6 is the primary engine. Tesseract at
  `C:\Program Files\Tesseract-OCR\tesseract.exe` is retained only as an
  emergency fallback when RapidOCR is unavailable.
- The name-banner OCR geometry and the sharpness floor are tuned for this
  mount/stand; if you change the setup, re-verify with a known card.
