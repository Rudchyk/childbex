# Issue #80 — Phase 80.2 / 80.2.1 / 80.3 browser verification

Real dwv 0.35.1 in the **production build** of ChildBEx (no injected guard,
no patched dwv), driven in headless Chrome over the DevTools protocol.
Synthetic DICOM only: generated per run, never committed, no patient data.
Everything runs on the local machine; the app's sign-in check and web fonts
are blocked (and recorded).

| File | Role |
| --- | --- |
| `manifest.mjs` | The complete scenario manifest: fixture, expected policy outcome (from DICOM PS3.3 and the approved policy), required steps, DPRs. |
| `make-dicom.mjs` | Synthetic single-Series generator (spacing, provenance, SOP Class, Modality, Image Type, frames, plane, Instance Number); every image barcoded with its index. |
| `serve.mjs` | Static server for the build and a stateful mock API (one Series, votes as the backend rules them, per-file delays and failures, request trace). |
| `cdp.mjs` | Minimal CDP driver; a synthetic signed-in reviewer for the private viewer. |
| `run.mjs` | The driver: records, per run, everything painted on draw layers (whole history, with visibility), every Ruler / Rectangle label Konva paints with its geometry at that paint, drawings' geometry in image pixels, the image on screen (barcode), toolbar changes and file completions (page time), dialog, Copy, requests. Asserts nothing. |
| `check.mjs` | The checks, from the manifest and the drawings' own geometry (oracle: image pixels × the fixture's spacing). No XFAIL; a missing run, step or record fails. |
| `summarize.mjs` | The sanitized per-run summary (`summary.json`) of a run and its check report. |
| `open.mjs` | Phase 80.3: opens one scenario in a visible Chrome window (real DPR, no instrumentation) for the owner's hands-on checks. |
| `orphans.mjs` | Diagnostic only (reads dwv through React internals; not an acceptance check): drawings left without an annotation after slice changes. |

## Reproduce

From the repository root (Node 22+, Chrome; `CHROME` overrides its path):

```sh
npx nx run gui:build
mkdir -p <out>/dicom
node docs/issue-80/verify/serve.mjs dist/apps/gui 4380 <out>/dicom &
node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9500
node docs/issue-80/verify/check.mjs <out>/results.json <out>/report.json
node docs/issue-80/verify/summarize.mjs <out>/results.json <out>/report.json <out>/summary.json
node docs/issue-80/verify/orphans.mjs http://localhost:4380 <out> 9600
```

`run.mjs … <scenario>[@dpr],…` runs a part (written as `results-partial.json`).

**Headed (Phase 80.3).** `HEADED=1 node docs/issue-80/verify/run.mjs …` runs
the same manifest in visible Chrome windows. The device pixel ratio is
real (`--force-device-scale-factor`), not CDP emulation, and the Fullscreen
API is the browser's own: `run.mjs` only records its calls and every
`fullscreenchange`. The window is brought to the front (the browser refuses
real fullscreen to a window in the background) and sized so that the page's
viewport is 1366 × 768 CSS px, as headless. `check.mjs` reads `headed` from
the results and then requires fullscreen granted by the browser and the
real DPR of each run.

For the owner's own checks: `node docs/issue-80/verify/open.mjs http://localhost:4380 <out> <scenario> [dpr]`.

Notes on the manifest:
- Every expected outcome is one policy code (or one verified calibration).
  Where dwv itself refuses or reports something before the policy's own
  check is reached, the manifest states what dwv does and the code that
  follows from it (e.g. duplicate Instance Numbers: dwv reports errors →
  `loadErrors`; two images at the same origin: dwv refuses one →
  `incompleteLoad`; Pixel Spacing `0`, `Infinity` or non-numeric: dwv cannot
  show the Series at all → `notDisplayed`, checked as such).
- The image drawn on is identified by its barcode. Where dwv chooses which of
  several images it shows first (partly stacked Series), the manifest lists
  the admissible instances; everywhere else exactly one.
- No step clicks the viewport for focus: dwv takes keys on the window, and a
  click with a draw tool starts a drawing that then keeps the arrow keys.
- Phase 80.2.1: every visible label paint is checked numerically against
  the oracle of its geometry at that paint; pending is checked against the
  completion of every requested file (private viewer); Copy is checked for
  the Ruler and the Rectangle of every scenario, with the calibration's
  limitation; `guardFailure` breaks a label node on the real page to show
  the production guard conceals its layer.
- Headless, focus mode runs with an **emulated** Fullscreen API (headless
  Chrome refuses the real one); headed (`HEADED=1`) it is the real one.
- Phase 80.3 steps (full scenarios): keys while the dialog is open
  (`dialog-keys`), window resize and back, leaving focus mode, deleting the
  Rectangle with undo and redo, and a Ruler between fixed image pixels
  (`fixed-geometry`, whole CSS pixels) compared across DPR 1 and 2.
  `petPatient` adds PET Image Storage.
- A page holds one viewer (the production UI has no multi-viewer page):
  in the browser, isolation is shown only for successive Series in one
  page (`successive`: nothing of the first Series' calibration reaches the
  second); two viewers at once are covered by the Jest integration test
  (real Konva layers, the production guard, fake dwv apps).

Results: Phase 80.2 in `../results/80.2/` (`../REPORT-80.2.md`), Phase
80.2.1 in `../results/80.2.1/` (`../REPORT-80.2.1.md`), Phase 80.3 in
`../results/80.3/` (`../REPORT-80.3.md`).
