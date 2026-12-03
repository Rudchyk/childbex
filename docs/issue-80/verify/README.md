# Issue #80 — Phase 80.2 browser verification

Real dwv 0.35.1 in the **production build** of ChildBEx (no injected guard,
no patched dwv), driven in headless Chrome over the DevTools protocol.
Synthetic DICOM only: generated per run, never committed, no patient data.
Everything runs on the local machine; the app's sign-in check and web fonts
are blocked (and recorded).

| File | Role |
| --- | --- |
| `manifest.mjs` | The complete scenario manifest: fixture, expected policy outcome (from DICOM PS3.3 and the approved policy), required steps, DPRs. |
| `make-dicom.mjs` | Synthetic single-Series generator (spacing, provenance, frames, plane, Instance Number); every image barcoded with its index. |
| `serve.mjs` | Static server for the build and a stateful mock API (one Series, votes as the backend rules them, per-file delays and failures, request trace). |
| `cdp.mjs` | Minimal CDP driver; a synthetic signed-in reviewer for the private viewer. |
| `run.mjs` | The driver: records, per run, everything painted on draw layers (whole history, with visibility), drawings' geometry in image pixels, the image on screen (barcode), toolbar, dialog, Copy, requests. Asserts nothing. |
| `check.mjs` | The checks, from the manifest and the drawings' own geometry (oracle: image pixels × the fixture's spacing). No XFAIL; a missing run, step or record fails. |
| `orphans.mjs` | Diagnostic only (reads dwv through React internals; not an acceptance check): drawings left without an annotation after slice changes. |

## Reproduce

From the repository root (Node 22+, Chrome; `CHROME` overrides its path):

```sh
npx nx run gui:build
mkdir -p <out>/dicom
node docs/issue-80/verify/serve.mjs dist/apps/gui 4380 <out>/dicom &
node docs/issue-80/verify/run.mjs http://localhost:4380 <out> 9500
node docs/issue-80/verify/check.mjs <out>/results.json <out>/report.json
node docs/issue-80/verify/orphans.mjs http://localhost:4380 <out> 9600
```

`run.mjs … <scenario>[@dpr],…` runs a part (written as `results-partial.json`).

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
The results of the run reported in `../REPORT-80.2.md` are summarised in
`../results/80.2/`.
