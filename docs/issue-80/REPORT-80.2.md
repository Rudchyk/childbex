# Issue #80 — Phase 80.2: one measurement safety policy (implementation)

Branch `fix/80-dicom-measurement-calibration`, on the Phase 80.1 evidence
commit `fa68bf6` (base `a3a3a0e`). Local, uncommitted work for independent
review: no commit, push, PR, merge or deployment. Synthetic data only.

**Result.** Canvas, dialog, Copy and toolbar now read one policy
(`DicomViewer.measurementPolicy.ts`). A whole volume is fail-closed until its
load, every instance's own header, dwv's slices (by SOP Instance UID) and dwv's
spacing and unit are verified. ChildBEx no longer writes dwv's global
`custom.labelTexts`: a per-viewer Konva guard paints every measurement label.

Validation:
- GUI unit tests: 1243 of 1244 pass. The one failure is an unrelated
  AddPatient test that is timing-dependent under load. It fails the same way
  on the unchanged base `fa68bf6` (two full runs), and passes 11/11 on its own
  there and here.
- Lint: 0 errors. Typecheck and build pass.
- Real dwv 0.35.1 in the production build: 37 of 37 manifest runs and
  2735 checks pass, with **0 failed and 0 XFAIL**.

Details are in §2 and `results/80.2/`.

## 1. What changed

All paths are under `apps/gui/src/components/lib/DicomViewer/`.

| File | Change |
| --- | --- |
| `DicomViewer.measurementPolicy.ts` (new) | The single policy: per-instance headers, provenance classification, whole-volume verification, readout, canvas label, Copy text, toolbar text. Pure, no dwv import. |
| `DicomViewer.labelGuard.ts` (new) | Per-draw-layer Konva `beforeDraw` guard: every Ruler/Rectangle label is the policy's text when painted; fail-closed; attach/detach. |
| `DicomViewer.tsx` | Per-instance headers on `loaditem`; volume verification from the load account, headers, dwv's slices, spacing and unit; guards attached on `drawlayeradd`, released on a new load or unmount; dialog and toolbar from the policy. No `custom.labelTexts` write. |
| `DicomViewer.css` | A dwv draw layer of the viewer is hidden until it is guarded. |
| `DicomViewerMeasurementDialog.tsx` | Shows the label exactly as painted; notes explained; data attributes for the unavailable code and calibration basis. Copy unchanged (`measurementClipboardText`). |
| `DicomViewerTools.tsx` | The calibration chip from the policy (`describeVolume`), with `data-status`. |
| `DicomViewer.calibration.ts`, `DicomViewer.measurement.ts` (+ specs) | Removed: folded into the policy (no second engine). |

### 1.1 One policy for canvas, dialog, Copy and toolbar (requirement 1)

- Volume: `verifyVolume` (`DicomViewer.measurementPolicy.ts:470`) → `VolumeCalibration` = verified (calibration + the verified slice UIDs) | pending | unavailable (code).
- Each drawing: `readMeasurement` (`:728`) reads only dwv's own quantification of the annotation, accepted only for a verified volume, an annotated image among the verified slices, the acquisition plane (no `planePoints`, no frame number), a finite value ≥ 0 and the unit dwv must use for that calibration; anything else, including a throw, is unavailable.
- Canvas: `canvasLabelText` (`:801`) through the guard (`DicomViewer.tsx:1327` resolver). Dialog: the same readout and the same `canvasLabelText` (`DicomViewer.tsx:1686`). Copy: `measurementClipboardText` (`:809`). Toolbar: `describeVolume` (`:827`, `DicomViewerTools.tsx:108`).
- `custom.labelTexts` is never written; dwv's label templates stay its defaults and its own label resolution (`Annotation#getText`) is never used (asserted in `DicomViewer.dwvLabel.spec.tsx`).

### 1.2 Fail closed for the whole volume (requirement 2)

`DicomViewer.tsx`:
- `loaditem` (`:1253`): the item's own header (`snapshotInstanceHeader`) is kept before dwv merges it (R4: dwv's merge by Instance Number loses tags; the merged header is never read for measurements).
- `computeVolume` (`:734`): the load account (`DicomViewer.loadAccount`), every instance header, dwv's slice UIDs, `get2DSpacing()` and `getLengthUnit()`; recomputed only after a load event (`volumeChanged`), the slice UIDs read once per change (`sliceUidsRef`, `:493`).
- `verifyVolume` order: no load → no images; given up/failed → incomplete; any error event (stored with errors, unattributed) → load errors; not ended/settled or stored < expected → **pending**; expected 0 or stored ≠ expected → incomplete; instances and slices must match one to one by SOP Instance UID (unique, each slice's UID among the headers) → otherwise instance mismatch; every instance classified (first failure wins), all equal → otherwise mixed; dwv's spacing must equal the verified one (x = columns, y = rows) in `unit.mm` (or `unit.pixel` for pixels) → otherwise not verified.
- A deliberately selected subset is a complete load of its own inputs (verified); a load in progress is pending; one with any failure is unavailable.
- R4 (the four 80.1 XFAILs): duplicate/missing Instance Numbers make dwv hold fewer slices than instances (instance mismatch), and per-instance headers expose mixed calibrations dwv's merged header hides. Unit: `measurementPolicy.spec.ts` "R4"; integration: `DicomViewer.spec.tsx` "uses each item’s own header"; browser: `mixed*`, `dupInstance*`, `noInstance`.
- Publication (`publishVolume`, `:1124`): the toolbar and every draw layer are updated **in the same task** as the change (`redrawDrawLayers` draws synchronously, `:386`); a new load publishes "pending" at once; a load failure after verification publishes at once (`:1288`), so a value no longer verified is never shown for another frame.

### 1.3 Provenance (requirement 3)

`classifyInstance` (`DicomViewer.measurementPolicy.ts:298`), per instance, strict DS (regex, ≤ 16 chars, finite, > 0, exactly two values; IS for aspect; all-empty = absent):
- Enhanced functional groups → unsupported geometry; Number of Frames > 1 → multiframe (invalid → unsupported); Rows/Columns ≤ 1 → unsupported.
- Any malformed PS / Imager / Nominal / Aspect → invalid spacing.
- Calibration Type multi-valued → contradictory; unknown value → unknown provenance; Imager and Nominal together → contradictory.
- PS = Imager or Nominal (PS3.3 §10.7.1.3: not corrected): with a Calibration Type → contradictory; else detector plane, or scanned film (Conversion Type DF) / scanned media.
- PS ≠ Imager/Nominal: GEOMETRY / FIDUCIAL as stated; no type → unknown provenance.
- PS alone: a stated type is accepted; a projection modality or SOP Class (explicit lists) → unknown provenance (modality alone never proves calibration); a valid orthonormal Image Orientation with Image Position → patient; else unknown provenance.
- No PS: a Calibration Type → contradictory; Imager → detector plane; Nominal → scanned film/media; Aspect only → aspect ratio only (unavailable); nothing → image pixels.
- Pixel Aspect Ratio contradicting the spacing ratio → contradictory.

Presentation (`PRESENTATION`, `calibrationStatus` `:594`): `mm`/`cm²` with qualifier ` (detector plane)`, ` (magnification-corrected)`, ` (fiducial-calibrated)`, ` (on scanned film)`, ` (on scanned media)`; patient sizes unqualified; pixels `px`/`px²`. Dialog level `patient` (green) only for patient-plane calibration; everything else `qualified`/`uncalibrated` (warning).

### 1.4 Per-viewer label guard (requirement 4)

`DicomViewer.labelGuard.ts`:
- `attachLabelGuard` (`:126`): one namespaced listener per Konva layer (`beforeDraw.measurementLabels`, Konva's public event API; Konva fires it before clearing and painting the layer), then a **synchronous** `layer.draw()`, then the draw layer's container gets `data-measurement-labels="guarded"`.
- `DicomViewer.css`: `.dicom-viewer-layers .drawLayer:not([data-measurement-labels='guarded']) { visibility: hidden; }`. dwv gives its draw-layer div the class `drawLayer` when it creates it and paints a new layer's existing annotations (`App#addDrawLayer`) **before** it fires `drawlayeradd`; those paints are on a hidden layer and are replaced by the guarded paint before the layer is shown.
- Every text node: the policy's text when its structure is dwv's (shape group `ruler-group`/`rectangle-group` > `label` > `text`) and its group id resolves to an annotation of **this viewer's** draw-layer data; dwv's drawing in progress (its temporary group directly on the layer) → `…`; a drawing in a position group without an annotation (orphan) → unavailable; any other structure, a missing id, or a throw → `Measurement unavailable`. If the layer's labels cannot even be found, the container loses the attribute (hidden).
- Text set only when it differs (Konva ignores equal values): at most one follow-up draw, no loop (unit-tested by running Konva's frames).
- Released (`detachLabelGuard`, `releaseLabelGuards` `DicomViewer.tsx:371`) on a new load / Clean (`releaseDwvData`) and on unmount; re-attaching replaces the listener; the #68 tick listener is untouched.
- No monkey-patching, no prototype changes, no React internals in production. (The pre-existing HiDPI `scaleDrawStyles`, from #68, still patches dwv's `Style` instance methods; unchanged here.)

### 1.5 Labels and notes (requirement 5)

`parseLabelExpression` (`:770`): the supported token (`{length}` for a Ruler, `{surface}` for a Rectangle) shows the verified measurement (or "Measurement unavailable"); every other character is the user's note, split on line breaks, each line `Note: …` on the canvas and in the dialog; other tokens (`{width}`, `{height}`, …) stay as typed text inside a note, never a value. Copy is value — calibration only (`measurementClipboardText`), never a note. The stored `textExpr` and quantification are unchanged (#81).

Multi-line notes: the dialog's label editor is a single-line field, so a note
with a line break cannot be typed in the browser. Multi-line expressions (from
stored annotations) are covered in `measurementPolicy.spec.ts`,
`labelGuard.spec.ts` and `labelGuard.integration.spec.tsx` (canvas and dialog
show `Note: …` per line; Copy has none).

## 2. Validation

Commands, exact results and the evidence files: `results/80.2/COMMANDS.md`.

### 2.1 Unit and integration (Jest)

| Spec | Tests | Covers |
| --- | --- | --- |
| `DicomViewer.measurementPolicy.spec.ts` (new) | 113 | DS/IS parsing; every provenance class and conflict; multiframe/enhanced/rows-columns; whole-volume order (pending, incomplete, load errors, instance/UID mismatch, duplicates, mixed, spacing/unit mismatch, subset); R4; readout (plane, frame, unit, finite, unknown image); label/note parsing incl. multi-line; Copy; toolbar. |
| `DicomViewer.labelGuard.spec.ts` (new, real Konva) | 20 | First paint is the policy's; later paints; length/area; multi-line; preview `…`; orphan → unavailable; unknown structures and throwing resolvers → unavailable; find failure hides the layer; no redraw loop; re-attach; detach keeps the #68 tick listener; two-layer isolation; the CSS rule. |
| `DicomViewer.labelGuard.integration.spec.tsx` (new) | 10 | The production component with real Konva layers: existing annotations hidden until guarded; pending → verified; canvas = dialog = Copy = toolbar; preview; orphan; edits/undo; a new load is unavailable at once and its layer guarded; a late error is unavailable without a frame; unmount; two viewers isolated; no `labelTexts`. |
| `DicomViewer.dwvLabel.spec.tsx` | 13 | dwv's own label code in Node: the policy's text, area digits agree with dwv's, unavailable never calls `getText`. |
| `DicomViewer.spec.tsx` | 116 | Incl. "one measurement policy for the whole volume": PS / IPS verified, PAR unavailable; no `labelTexts`; pending then unavailable on a failed item; per-item header (R4) → mixed; spacing mismatch → not verified; #68 ticks. |
| `DicomViewer.measurementDialog.spec.tsx` | 43 | The dialog from the policy: values, qualifiers, levels, basis, codes, notes, Copy, #77 request binding. |

All 21 DicomViewer suites pass (791 tests). The SeriesPage and review specs
(private viewer and voting, #70/#76) pass unchanged in the full run.

### 2.2 Real dwv, production build (headless Chrome)

Driver and checks in `verify/` (README there). The browser runs the production
build unmodified; the harness only records (Konva's public `Konva.stages`,
canvas paints, DOM, requests) and asserts in a separate step.

- Manifest: 35 scenarios, 37 runs (patient and private patient at DPR 1 and 2).
  - Patient-plane, detector-plane (Imager only; PS = Imager), GEOMETRY,
    FIDUCIAL, scanned film, scanned media and image pixels are verified.
  - Unavailable cases: aspect only; projection or no-plane PS without
    provenance; contradictory; unknown Calibration Type; PS zero, negative,
    infinite, non-numeric, with a unit, one value or three values;
    multi-frame; mixed (3 orders); duplicate or missing Instance Numbers;
    two projection images at one origin.
  - Also: a deliberately opened part or single file (subset), and two
    successive loads.
  - Private viewer: files delayed and out of order, a failed file, mixed
    values, mixed presence.
- Oracle: each drawing's geometry in image pixels (from the Konva shape and
  the inverse layer transform) × the fixture's spacing (x = columns, y = rows).
  It never reads the app's or dwv's values.
- Per run, the checks are:
  - canvas = oracle at every step;
  - other lines are notes;
  - the #68 ticks stay hidden;
  - dialog value and label = canvas; basis and code as stated;
  - Copy = `value — calibration`, with no note;
  - toolbar text and status;
  - **every visible paint in the whole history** is the policy's (no cleared
    history; hidden paints are recorded separately), and each layer held only
    the policy's text when first shown;
  - the instance drawn on (a barcode in the pixels) and that it stays;
  - slice change and back; anchor edit, undo and redo geometry;
  - zoom, pan, fit and actual pixels invariance; focus mode and fullscreen;
  - no browser prompt (#77); every draw layer guarded;
  - requests: none to `/api` from the public viewer; in the private viewer
    only Series, files (each exactly once) and the vote step's one vote with
    its precondition (#70/#76);
  - pending never claims a value; no page exceptions apart from the blocked
    sign-in check.
  - A missing run, step or record fails. There is no XFAIL.
- Result: **2735/2735 checks pass, 0 XFAIL** (`results/80.2/check-report.json`,
  `summary.json`).

The first full run failed 186 checks, every one from a wrong assumption about
dwv or the existing UI; none needed a policy change.
`results/80.2/ASSERTION-CHANGES.md` records each original expectation, the
corrected one, the observed behaviour, and why no safety criterion was
weakened.

What dwv itself does (found here, stated in the manifest, not hidden):
- PS `0\0.5`, `Infinity\0.5` and `abc\0.5`: dwv cannot show the Series at all.
  These runs are checked as "not displayed": tools disabled, no draw layer, no
  calibration claim, the viewer says so, nothing painted.
- Duplicate or missing Instance Numbers: dwv reports errors for the merged
  images, so the policy stops at `loadErrors` before its own instance/UID
  check. The browser never reaches that check in these cases; the unit and
  integration tests cover it, and it fails closed either way.
- Images without Image Position: dwv refuses a second image at the same
  origin, so the load is incomplete. Projection and scanned fixtures are
  therefore single images (the realistic form). `projectionStack` covers the
  refusal.
- With and without Pixel Spacing in one Series:
  - The local import never stacks them. It offers parts, and opening one is a
    deliberate complete subset (verified).
  - A private Series review is not split, but dwv refuses the image without
    spacing ("Only 2 of 3 images … loaded"), so it is unavailable
    (incomplete).
- The image dwv shows first is the one it decodes first. Private runs pin it
  with file delays. Elsewhere the check admits any loaded image, and requires
  a readable barcode that stays the same for the whole run.
- With a draw tool, a plain click on the viewport starts a dwv drawing, which
  then keeps the arrow keys (slice change does nothing). This is pre-existing
  dwv input behaviour, unchanged here. The harness does not click for focus,
  because dwv takes keys on the window.

### 2.3 Orphan drawings (requirement 5)

`verify/orphans.mjs` (a diagnostic that reads dwv through React internals; not
an acceptance check) ran five Series: patient and the four R4 cases. It drew
on two slices, made eight slice changes, and then a plain click with the
Ruler. **No drawing without an annotation appeared.** Every drawing stayed in
its position group, was visible only on its own slice, and carried the
policy's text (`results/80.2/orphans-diagnostic.json`). The 80.1 orphans are
not reproduced on this build, so no cause is claimed. Should one occur, the
guard paints a position-group drawing without an annotation as "Measurement
unavailable", and dwv's drawing in progress as `…`; both are unit-tested.

## 3. Requirements → evidence

| Requirement | Where |
| --- | --- |
| 1. One policy, no second engine | §1.1. `calibration`/`measurement` modules removed. Canvas = dialog = Copy = toolbar in the integration spec and in every browser run. |
| 2. Fail closed for the volume; R4 | §1.2. Policy spec "R4"; `DicomViewer.spec.tsx`. Browser: `mixed*`, `dup*`, `noInstance`, `privateFailedFile`, `privateMixed*`, `projectionStack`; pending in `privatePatient`; `subset` and `mixedPresence` (deliberate subsets). |
| 3. Provenance | §1.3. Policy spec. Browser: detector, detectorPsEqual, geometry, fiducial, scannedFilm, scannedMedia, pixels, and every unavailable case. |
| 4. Per-viewer guard, no global labelTexts | §1.4. Guard specs (unit and integration). Browser: every visible paint, layer shown only when guarded, all layers guarded. No monkey-patching or React internals in production. |
| 5. Dynamic labels and notes; orphans | §1.5, §2.3. Browser `note-label`/`note-copy`. Multi-line in the specs. |
| 6. Strong browser assertions | §2.2. |
| 7. Synthetic coverage | §2.1, §2.2. DPR 1/2; public and private; focus and fullscreen; zoom, pan, fit and actual pixels; anchors; undo/redo; successive loads; delays, order and failures; #68/#70/#76/#77. |
| 8. Annotation data kept for #81 | `textExpr` and quantification untouched. No backend/schema change, no DWV/Konva upgrade. |

## 4. Limitations and notes for review

- **Pre-existing patch:** the HiDPI `scaleDrawStyles` from #68
  (`DicomViewer.tsx:240`) still replaces methods on dwv's `Style` instance.
  It is unchanged by this phase and unrelated to labels; it is flagged only
  because the brief forbids new monkey-patching.
- **Pending state:** a measurement shows unavailable or `…` until the whole
  load has settled. Large Series show no values until then, by design.
- **Duplicate/missing Instance Numbers:** dwv merges these images, so they are
  never measurable while dwv 0.35 merges by Instance Number (R4). No fix is
  attempted in dwv.
- **Multi-line notes** cannot be typed in the dialog's single-line editor;
  they are verified from stored expressions (§1.5).
- **Browser harness:**
  - It blocks the app's existing sign-in check (Keycloak host) and Google
    Fonts, and records the attempts; the requests predate this change.
  - The private viewer uses a mock API and a synthetic signed-in reviewer.
- **Unrelated failing test:** `AddPatient.flow.spec.tsx` › "creates exactly
  one patient and uploads to it" fails under full-suite load ("uploading"
  instead of "completed"). It reproduces identically on the unchanged base
  `fa68bf6` (2 of 2 full runs) and passes on its own at both. It was left
  unchanged.
- **Lint:** the one warning in a changed file (mount effect, exhaustive-deps)
  existed at `a3a3a0e`. The repository is not Prettier-clean overall, and
  untouched files were not reformatted.
- **Not done (per the brief):** #81/#82, backend or schema, dependency
  upgrades, commit, push, PR, merge, deployment.

## 5. For the independent reviewer

1. Read `DicomViewer.measurementPolicy.ts` (`verifyVolume`, `classifyInstance`,
   `readMeasurement`), then `DicomViewer.labelGuard.ts`, then the
   `DicomViewer.tsx` diff (`loaditem`, `computeVolume`, `publishVolume`,
   `drawlayeradd`).
2. Re-run §2 with `results/80.2/COMMANDS.md`.
3. Things to challenge:
   - the Calibration Type and SOP Class lists in the policy;
   - accepting PS = Imager/Nominal without a Calibration Type as detector
     plane or scanned media;
   - the manifest's statements of dwv behaviour (§2.2);
   - the instances admitted where dwv picks the first image shown.
