# Issue #80 Phase 80.1: calibration safety spike

This spike is investigation evidence for [`../REPORT-80.1.md`](../REPORT-80.1.md). It is **not production code**:

- It is not imported by the app.
- It is not part of any Nx project, lint, test or CI target.
- It runs only locally, against synthetic DICOM it generates itself.

`guard.mjs` is a **prototype** of the per-viewer Konva `beforeDraw` label guard. It predates the owner decisions recorded in the report (§0), and it has a known gap: it does not detect R4 tag loss (report §5.1).

## Files

| File | Purpose |
|---|---|
| `make-dicom80.mjs` | Synthetic CT generator (256×256, explicit VR LE, per-slice Pixel Spacing / Imager / Nominal Scanned / Aspect Ratio / Instance Number). No patient data: patient name `SYNTHETIC^PHANTOM`, test UID root `1.2.826.0.1.3680043.10.9999`. |
| `spike80.mjs` | Browser driver. For each of 24 cases it loads the generated series into the built public viewer (`/dwv`). It then draws rulers and a rectangle at 1:1, opens the #77 dialog, edits labels, moves an anchor, does undo/redo and changes slice. It records DWV's values, the toolbar, the dialog and **every string painted on the Konva canvases**, with its phase. In `hook` mode it installs `guard.mjs`. |
| `guard.mjs` | The prototype guard (injected as a page script). |
| `cdp.mjs` | Minimal Chrome DevTools Protocol driver (headless Chrome, no Puppeteer). |
| `serve-gui.mjs` | Static server for the built GUI (SPA fallback). No API, no data. |
| `run-chunks.sh` | Runs `spike80.mjs` in parallel chunks. |
| `check-results.mjs` | Assertions over the result JSON. It exits 1 on any unexpected failure; known prototype gaps are reported as `XFAIL`. |
| `summarize.mjs` | One line per case from the result JSON. |
| `two/` | Case E: two raw DWV `App`s in one page (`index.html`); `e80.mjs` generates fixtures, serves itself and drives the page with and without the guard. |

## Versions used

These are the versions of the run recorded in `../results/`.

| | Version |
|---|---|
| Base commit | `a3a3a0ee33be70540328c4763aeae66589a02ef6` (`origin/main`) |
| dwv | 0.35.1 (`node_modules/dwv`, `package.json` `^0.35.1`) |
| konva | 9.3.22 |
| jszip / magic-wand-tool | 3.10.1 / 1.1.7 (two-viewer page only) |
| Node.js | 24.20.0 |
| Nx / Vite | 21.6.3 / 7.1.9 |
| Chrome (headless, `--headless=new`) | 159.0.8154.34 |
| OS | Windows 11; commands run in Git Bash |

## Reproduce

Run from the repository root. Outputs go to `$OUT`, which must be **outside the repository** or in a gitignored folder such as `tmp/`. It receives the fixtures, results, screenshots and Chrome profiles. Set `CHROME` if Chrome is not in a standard location.

```bash
OUT=tmp/issue-80-spike
S=docs/issue-80/spike

# 1. Build the GUI (output: dist/apps/gui).
npx nx run gui:build --skip-nx-cache

# 2. Serve it (keep running in another terminal).
node $S/serve-gui.mjs dist/apps/gui 4380

# 3. All 24 cases, baseline and guard, DPR 1 (4 parallel chunks each).
CHUNKS="iso,aniso,aspect,none,imager,nominal psZero,psNegative,psInfinity,psNaN,psUnit,psOne psThree,psNegImager,psUnitImager,psOneImager,mixed,mixedReversed mixedFirstOdd,mixedPresence,dupInstance,dupInstanceMixed,noInstance,partialMixed"
bash $S/run-chunks.sh http://localhost:4380 $OUT baseline 1 9500 $CHUNKS
bash $S/run-chunks.sh http://localhost:4380 $OUT hook     1 9510 $CHUNKS

# 4. DPR 2 subset.
bash $S/run-chunks.sh http://localhost:4380 $OUT baseline 2 9520 aniso,aspect,none psUnitImager,mixed,dupInstanceMixed
bash $S/run-chunks.sh http://localhost:4380 $OUT hook     2 9530 aniso,aspect,none psUnitImager,mixed,dupInstanceMixed

# 5. Two viewers in one page (case E), DPR 1 and 2.
node $S/two/e80.mjs $OUT/two-1 1 4390 9540
node $S/two/e80.mjs $OUT/two-2 2 4391 9541

# 6. Assertions and summary.
node $S/check-results.mjs $OUT/*-1-*/result-*.json
node $S/check-results.mjs $OUT/*-2-*/result-*.json $OUT/two-1/two-dpr1.json $OUT/two-2/two-dpr2.json
node $S/summarize.mjs $OUT/*/result-*.json
```

A single case runs on its own like this:

```bash
node $S/spike80.mjs http://localhost:4380 $OUT/one 1 9480 hook aniso
```

In the parallel steps 3–4 the two `run-chunks.sh` lines may run at the same time, as they did for the recorded run. A run takes a few minutes per chunk.

## What the assertions mean

See report §5.1. In short:

- **Every paint is recorded.** Each `fillText` call on a Konva canvas (each painted line in each frame, including the creation preview) is saved with the phase it happened in.
- **Guard runs:** every recorded string must be guard output that the case's calibration allows under the proposed policy. DWV's own formats fail.
- **Baseline runs:** every documented defect must still reproduce, and the independent oracle must hold:
  - 0.8\0.5 mm, 30×40 px → 35.3412 mm and 4.8 cm²;
  - x = columns.

Recorded output: `../results/check-dpr1.txt`, `../results/check-dpr2-two.txt`, `../results/summary.txt`.

## Limitations

- The private viewer, focus mode, fullscreen and #70/#76 behaviour are not exercised.
- The toolbar and the dialog's "Label on the image" are recorded but not asserted under the guard.
- Load order between files is not deterministic. Which slice of a mixed series is mis-measured changes between runs; the assertion covers both directions.
- The `fillText` spy and the React-fiber lookup of the DWV `App` are test instrumentation only, never a production technique.
