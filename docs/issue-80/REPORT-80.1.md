# Issue #80 — Phase 80.1: investigation and safety spike

Synthetic DICOM only; local only. No production code was changed.

Evidence preserved in the repository (this folder):

- `REPORT-80.1.md`: this report.
- `spike/`: the reproducible spike (fixture generator, browser driver, prototype guard, assertions). See `spike/README.md` for exact commands and versions.
- `results/`: assertion output, a compact per-case summary and representative synthetic screenshots from the re-run made when the evidence was preserved (§5).

## 0. Owner decisions for Phase 80.2 (preliminary architecture review)

Recorded from the preliminary review (Issue #80, comment 7353450000). The investigation is provisionally accepted. These decisions supersede the "owner decision" items in §8 and §9.

1. **Mixed-spacing series.** Disable measurement for the entire affected volume when calibration is mixed, missing in some instances, ambiguous or not fully verified. Do not enable physical measurements before load and metadata verification are complete.
2. **Projection radiography.** Qualify measurements by actual calibration provenance. Support verified detector-plane, GEOMETRY and FIDUCIAL calibration with explicit limitations. Unknown or contradictory provenance fails closed. Modality alone does not prove calibration.
3. **Nominal Scanned Pixel Spacing.** Allow verified measurements explicitly qualified as scanned-media dimensions. Use "film" only when the media is known to be film. Never imply patient dimensions.
4. **User notes.** Always distinguish user-entered text from verified measurement output, using a separate "Note:" line or an equally explicit presentation. Never include user notes in Copy Measurement. Resolve supported dynamic measurement tokens only through the shared safety policy. Unsupported tokens must not expose native unverified quantification.
5. **Konva approach.** The per-layer `beforeDraw` approach is provisionally approved for investigation. Phase 80.2 must prove:
   - attachment before the first visible paint;
   - safe layer lifecycle;
   - viewer isolation;
   - no recursive redraws;
   - fail-closed behaviour.

   Never rely solely on annotation events.

How the spike's prototype guard (`spike/guard.mjs`) relates to these decisions. It predates them:

- It shows Nominal Scanned as unavailable, where decision 3 allows a qualified scanned-media value.
- It shows notes as a quoted line, not a "Note:" line (decision 4).
- It does not check calibration provenance (decision 2).
- It does not detect R4 tag loss (§5, §9), which decision 1 requires.

It is evidence for the mechanism, not a model for the final policy.

## 1. Git preflight

- The Claude worktree was clean on `feat/77-dicom-measurement-dialog` (already merged in #79).
- `git fetch origin`: `origin/main` = `a3a3a0ee33be70540328c4763aeae66589a02ef6` (matches the expected base).
- Created `fix/80-dicom-measurement-calibration` from `origin/main`, with upstream unset so a push cannot reach `main`. HEAD = `a3a3a0e`, clean.
- Nothing unexpected. The Codex worktree was not touched.
- The investigation itself made no commits. The evidence was committed afterwards, at the owner's request (§11).

## 2. Root causes (source)

DWV source = `sourcesContent` of the installed `node_modules/dwv/dist/dwv.min.js.map` (0.35.1), i.e. exactly what ships.

| # | Defect | DWV source | ChildBEx source |
|---|---|---|---|
| R1 | DWV takes in-plane spacing from the **first** of PixelSpacing → ImagerPixelSpacing → NominalScannedPixelSpacing → **PixelAspectRatio** that has two values, **without validation**, and always labels it `unit.mm` | `src/dicom/dicomImage.js:63-86` (`getPixelSpacing`), `src/image/imageFactory.js:340-345, 487-491` | — |
| R2 | `Spacing` accepts negative and ±Infinity (only rejects NaN/0). Oriented spacing then takes `Math.abs`, so `-0.8\0.5` silently becomes 0.8×0.5 | `src/image/spacing.js:30-35`, `src/image/geometry.js:245-262` | — |
| R3 | Volume spacing is the **first-loaded** slice's. `appendSlice` never compares spacing, so every later slice is measured with it | `src/image/image.js:779-820` (only size, orientation, photometric and `meta` keys are compared; spacing is not in `MetaTagKeys`) | — |
| R4 | Merged metadata is keyed by Instance Number **after** the slice is appended. Duplicate or missing Instance Number throws, so the slice is in the image but its tags are missing from `getMetaData` | `src/app/dataController.js:300-335`, `src/utils/operator.js:38-110` | `DicomViewer.calibration.ts:74-84` (`imageSliceKey` → undefined) |
| R5 | Quantification = Konva/plane points × **volume** `get2DSpacing()`, not the annotated instance's spacing | `src/math/line.js:109-117, 180-193`, `src/math/rectangle.js:113-115, 194-220`, `src/app/viewController.js:371-375` | — |
| R6 | Uncalibrated area is labelled with a length unit: `unit.pixel` → "pixels" | `src/math/rectangle.js:209-219`, `src/utils/i18n.js:13-27` | dialog says `px²` (`DicomViewer.measurement.ts:335-340`), so canvas and dialog disagree |
| R7 | The canvas label is `replaceFlags(textExpr, quantification)`, so any flag (`{length}`, `{surface}`, `{width}`, `{height}`, `{min}`, …) is formatted, and free text is painted unchanged | `src/image/annotation.js:370-385`, `src/utils/string.js:115-154` | — |
| R8 | `custom.labelTexts` is **module-global** and read at every shape creation, including each preview frame | `src/app/custom.js`, `src/tools/ruler.js:320-327` (same in rectangle) | `DicomViewer.tsx:935-937` writes it on every `showStack` |
| R9 | The label suffix comes from ChildBEx's **first-slice** calibration, while DWV measures with the **first-loaded** slice and its own unvalidated rules. Invalid PS falls to `none` → **no qualifier** | — | `DicomViewer.calibration.ts:42-47` (`sliceValue` → first key), `:64` (`Number` ≠ DWV `parseFloat`), `:138-153` |
| R10 | #77 validates only the **dialog** (`readMeasurement`). Canvas and toolbar are not validated, so they can contradict it | — | `DicomViewer.measurement.ts:357-415` vs `DicomViewer.tsx:935-937` and `DicomViewerTools.tsx:105-188` |
| R11 | The preview label is built by the same factory path before any event fires | `src/tools/draw.js:740-756` (tmp annotation → `createShapeGroup` → `konvaLayer.draw()`) | `annotationadd`/`annotationupdate` listeners cannot be in time |
| R12 | The viewer container id is hard-coded, so two ChildBEx viewers cannot coexist in one document today | — | `DicomViewer.tsx:1414-1415` (`id="layerGroup0"`) |

## 3. Reproduction (real DWV 0.35.1, built ChildBEx `/dwv`, headless Chrome, DPR 1)

Each case was drawn at 1:1. The ruler is +30 px x / +40 px y, the rectangle 30×40 px. Shape points were read back from DWV's math shape (exact 30/40).

| Case | Toolbar | DWV spacing / unit | Canvas (ruler / rect) | Dialog | Verdict |
|---|---|---|---|---|---|
| iso PS 0.5\0.5 | mm · 0.5 × 0.5 | 0.5,0.5 mm | 25.00 mm / 3.000 cm² | 25 mm / 3 cm² | correct (oracle 25 mm, 3 cm²) |
| aniso PS 0.8\0.5 | mm · 0.8 × 0.5 | x0.5 y0.8 mm | 35.34 mm / 4.800 cm² | 35.34 mm / 4.8 cm² | correct (oracle 35.3412 mm, 4.8 cm²) |
| **A** aspect 1\2 only | Not calibrated | x2 y1 **mm** | **72.11 mm (NOT calibrated) / 24.00 cm² (NOT calibrated)** | unavailable | **defect**: pixel proportions printed as mm |
| **D** no spacing | Not calibrated | 1,1 pixel | 50.00 pixels / **1200 pixels** | 50 px / 1200 px² | **defect**: area in a length unit; contradicts the dialog |
| Imager 0.2\0.3 only | mm at detector | x0.3 y0.2 mm | 12.11 mm (at detector) | 12.11 mm at detector | qualified, consistent |
| Nominal 0.25\0.25 only | Not calibrated | 0.25 mm | 12.50 mm (NOT calibrated) | 12.5 mm on scanned film | mm painted for film |
| **B** PS 0\0.5 | — | — | load fails: "could not be displayed" | — | safe (no image) |
| **B** PS Infinity\0.5 / abc\0.5 | — | — | load fails | — | safe (no image) |
| **B** PS −0.8\0.5 | **Not calibrated** | 0.5,**0.8** mm (abs) | **35.34 mm** (no qualifier) | unavailable | **defect**: canvas and toolbar/dialog contradict each other; a physically invalid tag is used |
| **B** PS "0.8mm\0.5" | **Not calibrated** | 0.5,0.8 mm (`parseFloat`) | **35.34 mm** (no qualifier) | unavailable | **defect** (same) |
| **B** PS one value "0.8" | Not calibrated | 1,1 pixel | 50.00 pixels | 50 px | consistent; "pixels" area defect as D |
| **B** PS three values | Not calibrated | 1,1 pixel | 50.00 pixels | 50 px | same |
| **B** PS −0.8 + Imager 0.2\0.2 | **mm at detector** | **0.5,0.8 (from PS)** | **35.34 mm (at detector)** | unavailable | **defect**: claims detector plane, but measured with invalid PS |
| **B** PS "0.8mm" + Imager | mm at detector | 0.5,0.8 (from PS) | 35.34 mm (at detector) | unavailable | **defect** (same) |
| **B** PS one value + Imager | mm at detector | 0.2,0.2 (Imager) | 10.00 mm (at detector) | 10 mm at detector | consistent |
| **C** mixed PS [0.8\0.5, **0.4\0.25**, 0.8\0.5] | mm · 0.8 × 0.5 | 0.5,0.8 for **all** slices | slice 1: 35.34 mm; **slice 2: 35.34 mm** (true 17.67 mm) | slice 1: 35.34 mm; slice 2: unavailable (DPR 2 run) | **critical**: ×2 error painted unqualified |
| **C** same, reversed file order | mm · 0.8 × 0.5 | 0.5,0.8 | same | same | same |
| **C** odd spacing first [**0.4\0.25**, 0.8\0.5, 0.8\0.5] | mm · 0.4 × 0.25 | 0.25,0.4 for all | slice 1 17.67 mm; slice 2 **17.67 mm** (true 35.34) | — | **critical** (the error flips with which slice wins) |
| **C** partial (slice 2 only) | mm · 0.4 × 0.25 | 0.25,0.4 | 17.67 mm | 17.67 mm | correct for that slice |
| **C** PS present/absent per slice | — | — | load did not reach the "tools enabled" state in 20 s (`appendSlice` throws on `lengthUnit`); no banner captured | — | needs 80.2 follow-up |
| **C** duplicate Instance Number (same PS) | mm · 0.8 × 0.5 | 0.5,0.8 | 35.34 mm | 35.34 mm | "DICOM details incomplete" banner shown |
| **C** duplicate Instance Number, **different PS** | **mm · 0.8 × 0.5** | 0.5,0.8 | 35.34 mm | 35.34 mm on the slices it could resolve | **defect**: the odd slice's PS vanishes from the merged header (R4); only a generic banner warns |
| **C** no Instance Number | mm · 0.8 × 0.5 | 0.5,0.8 | 35.34 mm | 35.34 mm | banner; per-slice tags lost (R4) |
| **C** R4 cases, ruler drawn after a slice change | — | — | the Konva ruler group has **no DWV annotation** behind it and keeps a creation-preview label ("13.20 mm") | — | **observation** (all three R4 cases, re-run): root cause not investigated; 80.2 follow-up |

**Re-run correction (mixed spacing).** In the original run the 0.8\0.5 slice loaded first. Slice 2 (0.4\0.25) then showed 35.34 mm against a true 17.67 mm. In the re-run made when the evidence was preserved (`results/summary.txt`, `baseline-1-2`), the 0.4\0.25 slice loaded first. DWV spacing became x 0.25 / y 0.4, and a ruler on a 0.8\0.5 slice showed **17.67 mm against a true 35.34 mm**. The toolbar still said "0.8 × 0.5 mm/px" (screenshot `results/screenshots/mixed-dpr1-baseline.png`). The defect is the same, in the other direction: which slice is wrong depends on load order. The assertion therefore checks that two slices whose spacing differs by 2× are painted with the same value.

Load order: the merged `00200013` order was e.g. `["2","1","3"]` and `["3","2","1"]` between runs of the same files. The slice whose spacing becomes the volume's is non-deterministic in the order files are added. ChildBEx's toolbar shows the lowest Instance Number's value, which is not necessarily the one DWV used.

**E — two viewers (raw DWV, two `App`s, one page; ChildBEx's labelTexts rule replayed on load):** viewer A (PS 0.8\0.5, patient plane) painted **"68.27 mm (at detector)"** after viewer B (Imager only) loaded. The global `custom.labelTexts` leaked. ChildBEx viewers cannot be mounted twice in one document today (R12), so this is latent in the product but certain if two ever mount.

**F — labels (aniso):** canvas after saving each expression: `Lesion {length}` → "Lesion 35.34 mm"; **`12.5 mm` → "12.5 mm"** (free text painted as a measurement); `12.5 mm {length}` → "12.5 mm 35.34 mm"; `{length} {length}` → "35.34 mm 35.34 mm"; empty → "". Rectangle `W {width} H {height}` → **"W 15.00 mm H 32.00 mm"**. The dialog shows that text as "Label on the image", unvalidated beyond the area check. Undo/redo of a label edit works (one step each).

**Preview:** each mouse-move frame during creation paints DWV-formatted text ("4.472 mm", "8.944 mm", …), 198 painted strings with a unit per case, before any event fires.

**DPR 2** (aniso, aspect, none, mixed, psUnitImager): same values and behaviour. Slice-2 dialog in "mixed" = unavailable while the canvas paints 35.34 mm.

## 4. DWV event and rendering lifecycle (verified)

`loadURLs/loadFiles` → per file: `imageFactory.create` (spacing via R1) → first file: `DataController.add`; later files: `update` → `image.appendSlice` (R3) → `mergeObjects` by Instance Number (R4) → `dataadd`/`dataupdate` → `loadend` (can come early).

Draw: mousedown → `#setToDrawingState`; first mousedown on a stack → `drawlayeradd` (**before** the first preview paint, verified). Each mousemove: tmp `Annotation.init(vc)` (UID = **current** slice, `planePoints` only if not acquisition orientation) → `factory.setAnnotationMathShape` (`setTextExpr(custom.labelTexts ?? default)`, `updateQuantification`) → `createShapeGroup` (text = `getText()`) → `konvaLayer.draw()`. Final points: tmp destroyed → `AddAnnotationCommand` → `AnnotationGroup.add` → `annotationadd` → DrawLayer creates group → `konvaLayer.draw()`.

Anchor drag / translation: `DrawShapeHandler` → `annotation.getFactory()` (`toolOptions.draw` first, then defaults) → `updateShapeGroupOnAnchorMove` → `updateQuantification` → label → draw; `UpdateAnnotationCommand` → `annotationupdate`.

Undo/redo: commands → `annotationadd/remove/update` → `drawLayer.js:571-584` → `konvaLayer.draw()`.

**Every paint path ends in Konva `Layer.drawScene`, which fires `beforeDraw` before painting children** (`konva/lib/Layer.js:248-260`, Konva 9.3.22).

## 5. Browser results

### 5.1 Re-run of the preserved spike (authoritative)

When the evidence was preserved, the spike was re-run end to end from `docs/issue-80/spike/`:
- GUI rebuilt at `a3a3a0e`;
- every case in both modes at DPR 1;
- the DPR 2 subset;
- the two-viewer harness at DPR 1 and DPR 2.

Commands are in `spike/README.md`.

| Run | Cases | Assertions (`spike/check-results.mjs`) |
|---|---|---|
| DPR 1 baseline | 24 | defects reproduced, oracle holds (`results/check-dpr1.txt`) |
| DPR 1 guard | 24 | every painted string is guard output, except the 3 R4 XFAILs below |
| DPR 2 baseline + guard | 6 each: aniso, aspect, none, psUnitImager, mixed, dupInstanceMixed | same; 1 R4 XFAIL (`results/check-dpr2-two.txt`) |
| Two viewers (E), DPR 1 and 2 | baseline + guard | leak reproduced; under the guard, each viewer paints its own calibration |
| **Total** | | **215 PASS, 0 FAIL, 4 XFAIL (known prototype gap)** |

How the assertions work:

- **Every paint is checked.** The spike records every `fillText` call on the Konva canvases, which means every painted line in every frame. That covers creation preview, anchor drag, label edits, undo/redo and slice change.
- **Under the guard, every recorded string must be one of:**
  - "…" (creation preview);
  - "Measurement unavailable";
  - a quoted user note;
  - a value in a form the case's calibration allows under the proposed policy (§8): `mm`/`cm²`, `… (detector)`, or `px`/`px²`, written without DWV's trailing zeros.
- **DWV's own formats fail the check:** "4.800 cm²", "50.00 pixels", and an unquoted "(NOT calibrated)" or "(at detector)".
- **Baseline runs must reproduce each documented defect** (A, B, C, D, F, preview text, E) and the oracle: 35.3412 mm, 4.8 cm², and x = columns.

Results:

- **Guard, all non-R4 cases at DPR 1 and 2:** every painted string was guard output.
  - The creation preview painted only "…" for the shape being drawn.
  - An anchor drag repainted guard values live. The final 44.65 mm matches the oracle hypot(50·0.5, 46.25·0.8).
  - Mixed spacing showed "Measurement unavailable" on both slices (`results/screenshots/mixed-dpr1-guard.png`).
  - Konva resized label boxes correctly for two-line labels at DPR 1 and 2 (`aniso-dpr2-guard.png`).
- **Known prototype gap: R4 (XFAIL).** In `dupInstance`, `dupInstanceMixed` and `noInstance`, the prototype still painted values such as "35.34 mm".
  - DWV has already dropped the affected slices' tags from the merged header. In `dupInstanceMixed`, the odd slice's Pixel Spacing 0.4\0.25 is gone, so the header looks uniformly 0.8\0.5.
  - The prototype cannot see this. The policy (§8, decision 1) requires "unavailable".
  - 80.2 must detect lost tags and fail closed, for example by comparing the image's slice UIDs with the merged header and with the loader's Instance Number errors.
- **Correction to the original run.** In the original guard run, `dupInstanceMixed` and `noInstance` stopped with a spike-instrumentation error after the slice change (the ruler with no annotation, §3). The baseline `dupInstance`, `dupInstanceMixed` and `noInstance` runs also stopped there. Their painted strings were therefore never saved, and the R4 gap above was missed. The preserved spike records such a group instead of crashing (`annMissing`) and keeps the painted strings when a case errors. In the re-run, no case errored.
- **Regression spot checks under the guard:**
  - #68 rulers were drawn and selectable;
  - anchor editing worked;
  - a label edit gave one-step undo/redo;
  - 1:1 and slice change worked;
  - the #77 dialog opened.

  Focus mode, fullscreen, the private viewer and #70/#76 were **not** re-run in this spike. They belong to the 80.2 smoke.
- **Not committed:** fixtures (generated, `*.dcm` is gitignored), full result JSON (it includes local file paths and browser console noise), Chrome profiles, and all but six screenshots.

## 6. Extension points

| Candidate | Public? | Covers preview? | Per-viewer? | Assessment |
|---|---|---|---|---|
| `custom.labelTexts` | yes (`custom`) | yes | **no** (module-global) | Root of E. Cannot express validation. **Stop writing it.** |
| `annotationadd/update` listeners | yes | **no** (no event for tmp shapes; fires after the factory built the text) | yes | Too late; cannot be the guarantee. |
| `toolOptions.draw` custom factories (+ `supports()`) | `toolOptions` yes; **`RulerFactory`, `RectangleFactory`, `Line`, `LabelFactory` not exported** | yes | classes global, state could be per annotation | Needs reimplementing both factories (~400 lines of DWV Konva code) or subclassing a class reached via `annotation.getFactory().constructor` (unsupported). High coupling, high upgrade risk. |
| `i18n.t` override | yes | yes | no (global) | Changes unit words only; cannot fix values or free text. |
| **Konva `Layer.on('beforeDraw')` per draw layer** (attached on `drawlayeradd`, like #68's ticks) | Konva public event API, no patching | **yes** (proved) | **yes** (each viewer's own layers) | **Recommended.** Relies on DWV's Konva node conventions (`.label` > `.text`, group id = `trackingUid`, draw layer → `getReferenceLayerId()`), which #68 and the smoke tests already rely on. |

Not used: no prototype or global monkey-patching. The `fillText` spy is test instrumentation only.

## 7. Proposed architecture: one measurement safety policy

1. **`measurementPolicy` (pure, no DWV import), the single source of truth** for canvas, dialog, Copy and toolbar.
   - `classifySeries(meta, image)`: strict DS parsing (regex, finite, > 0, exactly 2 values) of PS, Imager, Nominal and Aspect, **per slice**.
     - Returns one of `patient | detector | film | pixel | unavailable(reason)`.
     - Mixed, invalid, multiplicity-ambiguous, R4-lost or multiframe → `unavailable`.
   - `verifyDwvSpacing(classification, vc)`: replicates only DWV's *selection* rule (which tag it would pick), never its math. Requires `get2DSpacing()` and `getLengthUnit()` to equal the verified calibration. Otherwise `unavailable`.
   - `annotationReadout(annotation, ctx)` → `{ measure: { value, unit, qualifier } | unavailable(reason), note }`.
     - Value = DWV's `quantification.length/surface` only.
     - Units: `mm`, `cm²`, `mm (detector plane)`, `px`, `px²`.
     - Note = the user expression with all `{flags}` removed, always rendered as a note, never as a value.
   - Reuses and replaces `DicomViewer.calibration.ts` and `readMeasurement` (#77 tests kept and extended).
2. **`labelGuard` (per viewer)**: on `drawlayeradd`, `konvaLayer.on('beforeDraw')`. For each `.label`:
   - annotation = this viewer's `AnnotationGroup.find(group.id())`;
   - image = view layer of `drawLayer.getReferenceLayerId()`;
   - text = `formatCanvas(annotationReadout(...))`;
   - not found (creation preview) → "…".
   - Removed on unmount. No `custom.labelTexts` writes at all: DWV defaults stay `{length}`/`{surface}`, and quantification never depends on the label.
3. **Dialog, Copy and toolbar** call the same policy. The toolbar shows the series classification (including "Measurement unavailable — calibration differs between slices"). The dialog's "Label on the image" = the guard's text, not `getText()`.
4. DWV's `textExpr` and `quantification` are left untouched, so the stored annotation is unchanged for #81. #81 must render through the same policy, never through `getText()`.

## 8. Behaviour matrix (proposal)

The original proposal, with rows amended by the §0 decisions where marked **(§0)**.

| Category | Canvas | Dialog / Copy | Toolbar |
|---|---|---|---|
| Uniform valid PS, single-frame, acquisition orientation, UID resolved, DWV spacing equal | `35.34 mm` / `4.8 cm²` | value + "Calibrated (Pixel Spacing)" | `mm · r × c mm/px` |
| Uniform valid Imager only | `12.11 mm (detector plane)` | value + "At detector plane — not corrected for magnification" | `mm at detector` |
| **(§0.2)** Projection radiography (Pixel Spacing with calibration provenance) | value qualified by verified provenance (detector plane, GEOMETRY, FIDUCIAL), with its limitation | value + provenance + limitation | provenance |
| **(§0.2)** Projection radiography, provenance unknown or contradictory | Measurement unavailable | reason | Calibration unverifiable |
| **(§0.3)** Nominal Scanned only, verified | value qualified as scanned-media dimensions ("film" only when the media is known to be film); never patient dimensions | same qualification | scanned media |
| Aspect Ratio only | Measurement unavailable | "no physical calibration" | Not calibrated |
| No spacing tags (DWV unit pixel, spacing 1,1) | `50 px` / `1200 px²` | value in px / px² | Not calibrated (pixels) |
| PS present but invalid (0, negative, nonfinite, malformed, ≠2 values), with or without fallback tags | Measurement unavailable | reason: invalid Pixel Spacing | Invalid calibration |
| **(§0.1)** PS differs between slices, present on some slices only, ambiguous, or not fully verified | Measurement unavailable (whole volume) | reason: differs between slices | Mixed calibration |
| **(§0.1)** Load or metadata verification not complete | Measurement unavailable | reason | — |
| Slice tags lost by DWV (duplicate or missing Instance Number) | Measurement unavailable (the prototype does **not** do this yet: §5.1) | reason | Calibration unverifiable |
| Multiframe (`NumberOfFrames` > 1 / `referencedFrameNumber`) or non-acquisition orientation (`planePoints`) | Measurement unavailable | reason | — |
| Creation preview | `…` | — | — |
| **(§0.4)** User label | measurement line + separate "Note: …" line (prototype: quoted line) | note shown as a note, never as a value; **never included in Copy Measurement** | — |
| **(§0.4)** Dynamic tokens (`{length}`, `{surface}`, `{width}`, `{height}`, …) | supported tokens resolved only through the policy; unsupported tokens never expose DWV's unverified quantification | same | — |

## 9. Unsupported cases and remaining risks

- Projection modalities (CR/DX/MG/XA/RF): Pixel Spacing may be uncorrected for magnification. **Decided (§0.2):** qualify by verified calibration provenance; fail closed when it is unknown. Not prototyped or tested in this spike.
- Enhanced/multiframe objects with spacing only in functional groups: DWV ignores them (shows pixels). Proposed: unavailable.
- Free-text notes can still *look* like values ("“12.5 mm”"). **Decided (§0.4):** a separate "Note:" line; never in Copy. The prototype's quoted line is not the final presentation.
- **R4 tag loss is not detected by the prototype** (§5.1, 4 XFAILs). 80.2 must detect it and fail closed for the whole volume (§0.1).
- **R4 observation:** after a slice change, a ruler drawn on these series stayed a Konva group with no DWV annotation behind it. It kept a creation-preview label: "13.20 mm" at baseline, "…" under the guard. The root cause was not investigated, so 80.2 must check it.
- In this spike ChildBEx still writes `custom.labelTexts`. Under the guard, the suffix it adds ("(NOT calibrated)", "(at detector)") therefore appears as a quoted note. 80.2 stops writing it (§7.2).
- Not covered by assertions: the toolbar under the guard (it is not changed by the prototype) and the dialog's "Label on the image" under the guard.
- The guard depends on DWV-internal Konva naming, so a DWV upgrade needs the smoke run. It is mitigated by failing closed (unknown structure → "Measurement unavailable").
- Konva `autoDrawEnabled`: a text change inside `beforeDraw` schedules one extra batch draw (idempotent; observed no loop).
- The hit graph is redrawn after the scene, so it stays consistent.
- PS present/absent per slice: the load did not complete in the spike; 80.2 must confirm the viewer's error state.
- Two-viewer leak is latent (R12); the guard removes it by construction.
- Mixed-spacing series lose *all* measurements. **Decided (§0.1):** fail closed for the whole volume. Note that #77's dialog currently accepts measurements per slice.

## 10. Proposed file changes for 80.2 onward (pending approval)

- **New** `apps/gui/src/components/lib/DicomViewer/DicomViewer.measurementPolicy.ts` + `.spec.ts`: classification, DWV-selection verification, readout, canvas/dialog/toolbar formatting. Independent oracle tests: 0.8\0.5 → 35.3412 mm / 4.8 cm², isotropic, x = columns, px / px², and every invalid/mixed/R4 case above.
- **New** `DicomViewer.labelGuard.ts` + `.spec.ts`: Konva `beforeDraw` attach/detach per draw layer, using a real `konva` Layer in jsdom where possible, or a fake layer.
- **Change** `DicomViewer.tsx`: drop the `custom.labelTexts` write (`:935-937`); install/remove the guard next to `keepRulerEndTicksHidden` (`drawlayeradd`); toolbar and dialog read the policy.
- **Change** `DicomViewer.calibration.ts`, `DicomViewer.measurement.ts`: fold into or re-export from the policy; strict parsing; keep the public shapes #77 tests use where reasonable.
- **Change** `DicomViewerMeasurementDialog.tsx`, `DicomViewerTools.tsx`: note vs measurement wording; mixed/invalid toolbar states.
- **Update** `DicomViewer.measurementDialog.spec.tsx`, `DicomViewer.dwvLabel.spec.tsx`, `DicomViewer.calibration.spec.ts`, `DicomViewer.measurement.spec.ts`.
- Browser smoke (local, synthetic): the spike's cases plus private viewer, focus mode, #70/#76 checks at DPR 1 and 2.
- Out of scope: #82 keyboard isolation, #81 persistence, unique container id (R12; separate issue suggested).

## 11. Commit SHA

The investigation itself made no commits (branch `fix/80-dicom-measurement-calibration` = `a3a3a0e`, clean).

At the owner's request, the evidence (this folder only) was then committed to that branch as `test(dwv): document calibration safety investigation for #80`. A file cannot contain its own commit SHA, so the SHA was reported to the owner alongside the push. There is no production code change, no PR and no merge.
