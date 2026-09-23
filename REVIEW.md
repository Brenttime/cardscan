# Scanner review and measured improvements

## Fixed in this pass

- **Frame mismatch:** overview detection ran on one frame, but native ROIs were
  subsequently read from the moving video. The browser now freezes one native
  canvas and uses it for both overview and crops. A real Chromium test changes
  the camera image during detection and verifies that the crop still contains
  the original pixels.
- **Wrong OCR color order:** the batch path sent Pillow RGB arrays directly to
  RapidOCR's BGR recognizer. Explicit conversion fixes collector-number reads
  without relaxing recognition thresholds.
- **Incomplete/oversized geometry:** high-rectangularity closed face contours at
  multiple contrast levels now outrank guesses from interior panels. This
  recovers whole cards and footers in the saved five-card scene instead of a
  sideways rectangle that included a hand.
- **Misleading timing:** the UI previously called a per-card finalization time
  (which excluded batch OCR and detection) "end-to-end". It now shows one actual
  browser capture-to-results measurement, plus separate backend batch timings.
  This measures receipt/render of identity data, not external artwork download.
- **Repeated history counts:** same-origin Web Locks allow one updated tab to
  own Auto. Manual scans respect that ownership. The batch endpoint rejects
  obsolete protocol clients. Duplicate signatures tolerate one grid cell of
  detector jitter, but are associated with position so a second physical copy
  elsewhere is not suppressed.
- **Fallback correctness:** a failed top-edge OCR probe now tries normal title
  windows before changing card geometry. Missing OCR returns consistently sized
  result tuples. Empty/ineligible scenes do not submit invalid batches. Photo
  uploads share the in-flight guard with camera scans.
- **Reduced frame copying:** scene geometry detectors share the decoded RGB and
  grayscale arrays. Single-card detection behavior is otherwise retained.

## Evidence

The original `tests/regression.py` failed on a scene signature assertion before
this work. It now passes, including the unresolved-promo safety check. No score
threshold was relaxed to force a match.

Controlled saved-image replay of `five-card-clean-scene-browser.jpg`
(three baseline runs, five verification runs):

| Metric | Before | After |
|---|---:|---:|
| Correct exact printings | 2 / 5 | 5 / 5 in all five runs |
| Wrong printing IDs | 0 | 0 |
| Complete Python replay | 850–1009 ms | 551–679 ms |
| Median complete replay | 863 ms | 582 ms |

The replay includes decode, detection, ROI JPEG preparation, batch OCR and
history publication in a temporary directory. It is **not** a claim about
physical camera-to-screen latency; use the new UI measurement for that.
Results vary with CPU load. Tests do not modify the user's history.

## Test commands

From `C:\Users\brent\cardscan`:

```bat
.venv\Scripts\python.exe tests\test_scene_pipeline.py
.venv\Scripts\python.exe tests\test_desk_detection.py
.venv\Scripts\python.exe tests\regression.py
.venv\Scripts\python.exe tests\replay_scenes.py --runs 5 --output report.json
node tests\browser_scene.cjs
```

Browser tests use the existing Playwright installation in
`%USERPROFILE%\browser-tools\node_modules\playwright-core` and Google Chrome.
`PLAYWRIGHT_MODULE` can point to another Playwright installation. They stub
camera/API input and never send scan requests to the real application.

## Seven-card desk follow-up

The user's next scan found four candidate regions but resolved only two exact
printings. Added border-based proposals: dark-border contour sweeps, unclosed
edge contours for reflective cards, and a narrow saturated hue mask that does
not merge red cards into brown wood. These supplement weaker interior guesses
without displacing existing complete-face detections.

`tests/test_desk_detection.py` verifies one distinct polygon per independently
annotated physical card centre. The original desk image now detects **7/7**
positions. The later image, `desk-scene-with-feast.jpg`, also includes Feast of
Succession and verifies **8/8**, including the separate card by the stand.
Tests also pass at 1920/1600 px and 0.8× brightness. Typical decode+detection
measurements were 167–218 ms on the latter image (this excludes recognition).

Batch title crops now concentrate on a single text line and separately retry
full-art title/subtitle layouts. The UI explicitly separates detected regions,
attempts, titles read, and exact printings instead of conflating them.

## Known limitations — not solved by this pass

- Detection coverage on the desk frames is fixed, but **exact-print recognition
  is not yet complete** on their downsampled replays. Glare and tiny collector
  text remain unresolved in some crops. See:
  `tests\replay_scenes.py --include-known-failures`.
- Detection is still heuristic. Touching/overlapping cards, full-art cards that
  blend into a wood background, and clipped/glared titles need a broader dataset
  and a more general detector, not more individual-card coordinates.
- A 900 ms target is not a hard cancellation guarantee: OCR calls and batch
  processing can still exceed it. Batch time and per-card time must not be
  confused. Expensive fallback work needs a shared time budget in a future pass.
- Unique-printing decisions mean unique **in the local index**, which can go
  stale. Reprints, promo stamps and near-identical artwork must not be guessed.
- Auto tracking is local to the owning browser tab, not persistent across
  reloads; re-enabling Auto deliberately rearms the visible cards.
- The app is a local development server, not an authenticated public service.
- `server.py` remains large. Detector, OCR, identity resolution and persistence
  should be separated after their real request-path tests are expanded.

A pre-change source/history backup was saved outside the project at:
`C:\Users\brent\AppData\Local\Temp\cardscan-before-review-lutut_wx`.
