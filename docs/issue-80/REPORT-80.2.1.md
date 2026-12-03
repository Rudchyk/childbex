# Issue #80 — Phase 80.2.1: targeted measurement safety hardening

Branch `fix/80-dicom-measurement-calibration`. The reviewed HEAD was
`e472f364e0fafe78205981d1e92dfd6c1d1d8380`.

This is local, uncommitted work for independent review: there has been no
commit, push, PR, merge or deployment. Only synthetic data was used. There
are no backend, schema or dependency changes, and nothing from #81 or #82.

Scope: the five independent review findings F1–F5 only. The 80.2
architecture is unchanged (one policy, a per-viewer Konva guard, whole
volume, fail closed).

Line references below are to the working tree of this phase. Those in
`REPORT-80.2.md` refer to `e472f36`.

**Result**

| | Result |
| --- | --- |
| Targeted tests | 21 DicomViewer suites: 832/832 pass (80.2: 791). |
| Full GUI suite | 1284 of 1285 pass. The one failure is the pre-existing AddPatient test, already reproduced on the unchanged base (see below). |
| Lint | 0 errors, 97 warnings, as in 80.2. In changed files there is only the pre-existing mount-effect warning. |
| Typecheck, build | Both pass. |
| Real dwv 0.35.1, production build | 50 of 50 runs (48 scenarios, 13 of them new), 3959 checks: **3959 passed, 0 failed, 0 XFAIL**. |

The AddPatient failure is `AddPatient.flow` › "creates exactly one patient and
uploads to it" ("uploading" instead of "completed"). It reproduced on the
unchanged base `fa68bf6` in Phase 80.2, passes 11/11 on its own, and no
AddPatient code or test was touched.

All paths in §1 are under `apps/gui/src/components/lib/DicomViewer/`.

## 1. Findings and fixes

### F1 — Patient-plane provenance was a negative fallback

**Finding (confirmed).** `classifyInstance` called Pixel Spacing a "size in
the patient" whenever an image was not recognised as projection radiography
(`isProjection`, a deny list of SOP Classes and Modalities) and had a valid
Image Orientation and Position. So the following images all became
patient-plane measurements:
- an unknown SOP Class;
- a missing SOP Class or Modality;
- Secondary Capture with image-plane attributes;
- a CT localizer.

The 80.2 Jest fixtures relied on this gap. Their headers had no SOP Class
and no Modality at all, and were verified only because of it.

**Fix.** The deny list is replaced by a positive list, checked against the
image's own header (`DicomViewer.measurementPolicy.ts`):
- `CROSS_SECTIONAL` (:270) lists the single-frame Image Storage SOP Classes
  that include the Image Plane Module. There, PS3.3 C.7.6.2 defines Pixel
  Spacing as "Physical distance in the patient between the center of each
  pixel". The classes are:
  - CT `1.2.840.10008.5.1.4.1.1.2`, Modality `CT`;
  - MR `…1.4`, Modality `MR`;
  - PET `…1.128`, Modality `PT`.
- `crossSectional` (:287) also requires the Modality of the IOD and reads
  Image Type (0008,0008). Image Type is Type 1 in all three Image Modules
  (PS3.3 C.8.2.1.1.1, C.8.3.1.1.1, C.8.9.4.1.1).
- Image Type is read as now added to the header snapshot (`POLICY_TAGS.imageType`, :34).
- In `classifyInstance` (:408–411), the patient basis now requires a
  supported cross-sectional image and then a valid image plane. Anything
  else "cannot be determined" (PS3.3 §10.7.1.1).

| Image | Result (code) |
| --- | --- |
| CT, Image Type `…\…\AXIAL` ("a CT Cross-sectional Image": transverse, coronal, sagittal, oblique), valid plane | size in the patient |
| MR with any Value 3 except `PROJECTION IMAGE` (maps, MPR, vendor terms); PET (no Value 3 terms defined) | size in the patient |
| CT, Image Type Value 3 `LOCALIZER` | `localizer` (new) |
| CT without Value 3, or with a Value 3 other than AXIAL / LOCALIZER; Image Type missing or with fewer than 2 values; Value 1 not ORIGINAL / DERIVED or Value 2 not PRIMARY / SECONDARY (F1.1, §5); MR `PROJECTION IMAGE`; Modality not that of the SOP Class | `unsupportedImageType` (new) |
| Unknown, missing or empty SOP Class; missing Modality; Secondary Capture, projection radiography or any other SOP Class with Pixel Spacing and an image plane | `unknownProvenance` |

These are unchanged and do not depend on the SOP Class:
- Imager Pixel Spacing → detector plane;
- Nominal Scanned Pixel Spacing → scanned film or scanned media;
- GEOMETRY / FIDUCIAL (with their description, F4) → qualified values.

**Documented as unsupported** (`UNAVAILABLE_REASON`):
- multi-frame and enhanced (functional-group) objects;
- localizers;
- MR projection images;
- CT images whose Image Type Value 3 is not AXIAL, such as vendor
  reformats labelled otherwise;
- Secondary Capture without Nominal Scanned Pixel Spacing;
- NM, US, RT and every other IOD without a positively listed image plane.

**Tests.** The F1 block of `DicomViewer.measurementPolicy.spec.ts` (:811) covers:
- an unknown SOP Class;
- a missing SOP Class or Modality, including the 80.2 fixture shape;
- Secondary Capture with image-plane attributes (Modality `OT` and `CT`);
- a CT localizer, also in lower case with spaces;
- every malformed CT Image Type;
- an MR projection image, and a SOP Class with another Modality;
- one localizer disabling a whole series;
- valid cross-sectional CT (ORIGINAL and DERIVED, oblique), MR and PET.

The fixtures of the viewer, dialog, dwvLabel and integration specs now
carry a synthetic CT identity: SOP Class, Modality and Image Type.

### F2 — The label guard was not fully fail-closed

**Finding (confirmed).** Take a text node whose setter throws, both for the
resolved label and for "Measurement unavailable". With it:
- `guardLayerLabels` returned `true`;
- the layer was marked guarded;
- the native text stayed visible.

In addition:
- a failed attach (listener registration or first paint) left the earlier
  guarded mark in place;
- a viewer repaint (`redrawDrawLayers`) that threw was ignored.

**Fix** (`DicomViewer.labelGuard.ts`):
- **Read-back rewrite.** `rewrite` (:85) sets a text and then reads it back.
  A setter that throws, or one that ignores the value, is a failure.
- **Layer check.** `guardLayerLabels` (:120) is true only when every text
  node now holds its guarded text. "Measurement unavailable" counts when the
  guarded text itself could not be set. A single failing node makes the
  whole layer unsafe.
- **Concealing.** `concealLayer` (:150) never throws and hides a layer by
  every available means. It removes the container's guard mark, so
  `DicomViewer.css` hides the layer. It also turns off Konva's own layer
  visibility (`GuardLayer#visible`, :55).
  - Konva then sets the layer canvas to `display: none`.
  - Inside `beforeDraw`, the paint in progress clears the canvas and draws
    nothing. The old pixels are removed too, with or without a container.
  - dwv never sets a draw layer's own Konva visibility (only that of groups
    and labels), so the guard can own it.
- **Attaching.** `attachLabelGuard` (:182) now returns whether the layer is
  shown.
  - It first removes the mark, so a re-attach that fails never leaves an old
    mark.
  - On every `beforeDraw` it rewrites all labels. It shows the layer (mark
    plus Konva visibility) only after a fully successful pass with a
    container.
  - Every failure conceals the layer: listener registration, a missing
    container, a first paint that throws or during which the guard did not
    run, or a pass that failed.
  - Per-layer state (`guards`, :168) records how often the guard ran and
    whether its last pass was safe.
- **Repainting.** `redrawLabelGuard` (:236) repaints a guarded layer. It
  conceals the layer when the layer is not guarded, when the paint throws,
  or when the guard did not run or failed during the paint.
  - `DicomViewer.tsx` `redrawDrawLayers` (:388–392) uses it. It is the
    repaint, in the same task, after an invalidation: load error, new
    verification, slice data, unmount.
- **Detaching.** `detachLabelGuard` (:262) also conceals via Konva when
  there is no container.
- **Recovery.** A later fully guarded paint shows the layer again. A
  persistent failure keeps it hidden, and causes no repaint loop: the
  visibility is set only when it changes.

**Tests** (real Konva 9.3.22, the version dwv draws with). The F2 block of
`DicomViewer.labelGuard.spec.ts` (:308, 14 tests) covers:
- the reviewer's case (both setters throw), and a setter that silently
  ignores the value;
- a label that only takes "unavailable", and one bad label among good ones;
- listener registration that throws after a successful attach;
- a missing container;
- a first paint that throws, and one during which the guard never ran;
- a failed repaint after invalidation;
- a repaint that throws or skips the guard;
- repainting an unguarded or detached layer, and detaching without a
  container;
- reattachment after a failure, and recovery from a transient failure.

Each failure case asserts:
- the mark is removed;
- `layer.visible() === false`;
- the canvas has `display: none`;
- nothing is painted (no old value, no native text).

The integration test `DicomViewer.labelGuard.integration.spec.tsx:426`
goes through the viewer. A verified label's node refuses new text, then a
load error invalidates the volume. The layer is concealed in the same task,
and nothing is painted after that.

#### Guard visibility lifecycle

A draw layer of the viewer is in one of three states. **Shown** means it has
the container mark `data-measurement-labels="guarded"` and its Konva layer
is visible. **Hidden** means it has no mark: `DicomViewer.css` hides any dwv
`drawLayer` without it. **Concealed** means hidden and also Konva
`visible(false)`, so its canvas is `display: none` and a paint draws nothing.

1. **Created by dwv** (before `drawlayeradd`): hidden, because the CSS
   default hides a layer without the mark.
2. **`attachLabelGuard`** (on every `drawlayeradd`, for each layer of the
   viewer):
   - the mark is removed, which hides the layer;
   - the listener is replaced;
   - the layer is painted synchronously.
   The paint's `beforeDraw` shows the layer only after a fully guarded pass
   with a container. Every failure conceals it.
3. **Every later paint** (dwv: drawing, edit, undo/redo, slice, zoom; the
   viewer: `redrawLabelGuard` after an invalidation):
   - `beforeDraw` rewrites and reads back every label;
   - success shows the layer, failure conceals it, before Konva paints.
   - A repaint that throws, or during which the guard did not run,
     conceals the layer.
4. **Recovery:** a concealed layer is shown again only by a later fully
   guarded paint, or by a re-attach that succeeds.
5. **`detachLabelGuard`** (a new load, unmount, `releaseDwvData`):
   - the guard state and listener are removed;
   - the mark is removed, so the layer is hidden;
   - without a container, the layer is concealed via Konva.
   An unguarded layer is never shown.

### F3 — Spacing tolerance had an absolute floor

**Finding (confirmed).** The previous rule was
`|a − b| ≤ 1e-9 · max(1, |a|, |b|)`. It accepted any two spacings below
about 1e-9 as equal, for example 1e-10 and 1e-9.

**Fix.** `sameSpacing` (`DicomViewer.measurementPolicy.ts:139`) is purely
relative: `|a − b| ≤ 1e-9 · max(a, b)`, with no absolute floor. Zero,
negative and non-finite values never match. The same decimal written in any
valid notation (`0.5`, `5e-1`, `.50`) still compares equal. One rule is used
everywhere:
- between instances (mixed calibration);
- between row and column of each instance;
- against dwv's spacing (`verifyVolume`, :567);
- for the Pixel Aspect Ratio.

**Tests.** The F3 block (:923) covers:
- 1e-10 against 1e-9, and against 1.0001e-10;
- material differences (5e-4 and 2e-7 relative);
- equal representations, and one-ulp rounding;
- zero, negative, NaN and Infinity;
- a volume of tiny but different spacings;
- matching and mismatching row and column spacing;
- dwv spacing that differs slightly, or only at a tiny scale.

### F4 — Calibration provenance and its limitations

**Finding (confirmed).** A Pixel Spacing Calibration Type without its
Calibration Description was accepted. PS3.3 Table 10-10 (Basic Pixel
Spacing Calibration Macro) gives Pixel Spacing Calibration Description
(0028,0A04) Type 1C: "Required if Pixel Spacing Calibration Type
(0028,0A02) is present". There is no "may be present otherwise", so the
description must not appear without the type.

Copy also dropped the GEOMETRY / FIDUCIAL limitation and the calibration
description.

**Fix.**
- **Incomplete calibration.** A type without a (non-empty) description, or
  a description without a type, is the new `incompleteCalibration` code
  (`classifyInstance`, :379). The description is normalised to one line.
- **`CalibrationStatus.limitation`** (:629) is a sentence that travels with
  every copied value:
  - GEOMETRY: "Valid only for objects close to the central ray at the
    assumed depth in the patient." followed by the images' description;
  - FIDUCIAL: "… at the depth of the fiducial." followed by the
    description;
  - detector plane: "At the detector plane: not corrected for geometric
    magnification, not a size in the patient.";
  - scanned film: "A size on the scanned film, not in the patient.";
  - scanned media: "A size on the scanned medium (not stated to be film),
    not in the patient.";
  - pixels: "Image pixels, not millimetres.";
  - patient plane: none.
- **Copy.** `measurementClipboardText` (:879) writes `Kind: value unit
  (qualifier) — label. limitation`.
- **Unchanged.** The detector-plane and scanned-media qualifications stay
  distinct: different labels, qualifiers and limitations. The dialog and
  toolbar texts are unchanged.
- **Fixtures.** Every synthetic GEOMETRY / FIDUCIAL fixture (unit and
  browser) now has its description.
  - New browser cases: `geometryNoDescription` and `descriptionNoType`.
  - `contradictory` gained a description, so that it still tests the
    contradiction (a type on uncorrected spacing) rather than stopping
    earlier at the missing description (§2.3).

**Tests.** The F4 block (:994) covers:
- a type without a description (absent, empty, blank);
- a description without a type (projection and CT);
- the GEOMETRY / FIDUCIAL limitation and the normalised description in the
  copied text;
- distinct detector, media and film copies.

### F5 — Browser verification strengthened

The harness is in `docs/issue-80/verify/`. Every item runs on real dwv in
the production build.

| Item | Done |
| --- | --- |
| Pending against actual completion | In the private viewer the page records when each requested file completed (XHR `loadend`) and every toolbar change (MutationObserver), in page time. Checks:<br>- every file completed;<br>- no calibration claimed and no measurement value painted before the last file completed;<br>- "verified" only after it, with all files done;<br>- a real in-flight window (the first file done ≥ 500 ms before the last);<br>- never "unavailable" on the way to "verified".<br>The old 3-second sampling, which also accepted a "verified" state at any time, is removed. |
| A drawing while the load is incomplete | **Not supported by the viewer.** It sets up its tools only after dwv's `loadend` (its settle step), so no drawing can exist before every requested file has completed. `privateDrawPending` makes the attempt with 1 of 3 files completed and dwv's first image on screen: it clicks the Ruler and drags on the image. Checks: tools disabled, no drawing and no draw layer created, no calibration shown, nothing painted. A pending verification with drawings present stays covered by the unit and integration tests (`DicomViewer.measurementPolicy.spec.ts:651`, `DicomViewer.labelGuard.integration.spec.tsx:396`). |
| Numerical correctness of visible labels | A wrapper of Konva's `Layer#drawScene` (it only reads) records every Ruler / Rectangle label painted, with its drawing's geometry in image pixels at that paint. Every visible committed label must equal the oracle (image pixels × the fixture's spacing), not merely match the format. A drawing still being drawn must show "…". |
| Copy for Ruler and Rectangle | `copy-rectangle` is now a required step of every scenario. Copy must equal the oracle value, the manifest's calibration label and its limitation (F4). The dialog value is also checked against the oracle. |
| New provenance and guard scenarios | 13 new scenarios (§2.2). `guardFailure` breaks the ruler's Konva text node on the real page (its setter is ignored and it reads back a stale text). After dwv's next repaint (zoom) the production guard has concealed the layer (mark removed, Konva hidden, canvas not displayed), and the stale text was never painted visibly. Once the node works again, the next repaint shows the layer with the oracle values. |
| Isolation with real dwv | A production page holds one viewer: there is no multi-viewer page, and none was added. In the browser, `successive` shows successive Series in one page: every paint after the second load is checked against the second Series' calibration. Two viewers at once (same annotation id, different calibrations) are covered by the Jest integration test, on real Konva layers with the production guard and fake dwv apps. |
| Emulated versus real fullscreen | The checks are renamed `focus-mode (emulated fullscreen)` and `focus-dialog (emulated fullscreen)`. The README and the driver state that the Fullscreen API is emulated, because headless Chrome refuses it. **Real headed fullscreen acceptance has not been performed** and needs a manual check. |

## 2. Validation

### 2.1 Unit, lint, typecheck, build

The commands are in `results/80.2.1/COMMANDS.md`.

| Check | Result |
| --- | --- |
| `npx jest -c apps/gui/jest.config.ts DicomViewer` | 21 suites, 832/832 |
| `DicomViewer.measurementPolicy.spec.ts` | 139 (80.2: 113) |
| `DicomViewer.labelGuard.spec.ts` | 34 (80.2: 20) |
| `DicomViewer.labelGuard.integration.spec.tsx` | 11 (80.2: 10) |
| `DicomViewer.dwvLabel.spec.tsx`, `DicomViewer.spec.tsx`, `DicomViewer.measurementDialog.spec.tsx` | 13, 116, 43: unchanged counts, CT identity added to their fixtures |
| `npx nx run gui:test --skip-nx-cache` | 45 suites; 1284 passed, 1 failed (the pre-existing AddPatient test above) |
| `npx jest … AddPatient.flow` | 11/11 |
| `npx nx run gui:lint --skip-nx-cache` | 0 errors, 97 warnings; in changed files only `DicomViewer.tsx:1408` (pre-existing) |
| `npx nx run gui:typecheck`, `npx nx run gui:build` (all `--skip-nx-cache`) | Both pass. The browser runs used this build, which is newer than every changed source file. |

### 2.2 Real dwv in the production build

**Final run:**
- 50 of 50 manifest runs, none missing or extra, with no driver error;
- **3959 / 3959 checks passed, 0 failed, 0 XFAIL** (`results/80.2.1/check-report.json`, per run `summary.json`);
- 4403 visible label paints, each checked numerically against the oracle;
- the orphan diagnostic found no drawing without an annotation.

The first full run had 2 failures in `contradictory`, both from a fixture
(§2.3). The final run is a complete re-run.

New scenarios, each with the result observed on real dwv:

| Scenario | Fixture | Result |
| --- | --- | --- |
| `mrPatient` | MR Image Storage, Modality MR, Image Type `ORIGINAL\PRIMARY\M\ND`, PS 0.8\0.5 | verified, size in the patient; Ruler 37.5 mm = oracle |
| `unknownSopClass` | an undefined SOP Class, image plane, PS | `unknownProvenance` |
| `noSopClass` | no SOP Class UID in the data set | `unknownProvenance` |
| `noModality` | no Modality | `unknownProvenance` |
| `scPlane` | Secondary Capture, `DERIVED\SECONDARY`, image plane, PS | `unknownProvenance` |
| `ctLocalizer` | CT, Image Type `ORIGINAL\PRIMARY\LOCALIZER` | `localizer` |
| `ctNoImageType` | CT without Image Type | `unsupportedImageType` |
| `geometryNoDescription` | GEOMETRY without its description | `incompleteCalibration` |
| `descriptionNoType` | CT with a description and no type | `incompleteCalibration` |
| `tinyPatient` | PS 1e-4\1e-4 | verified; Ruler 0.0075 mm, Area 0.0000003 cm² = oracle |
| `mixedTiny` | PS 1e-4 / 1e-5 / 1e-4 | `mixedCalibration` |
| `guardFailure` | CT, verified | the broken node conceals the layer (mark removed, Konva hidden, canvas `display: none`); the stale text is never painted visibly; the toolbar stays verified; recovery shows the layer with 37.5 mm / 7.5 cm² |
| `privateDrawPending` | 3 files, two delayed 6 s | the draw attempt is made with 1 of 3 files completed: tools disabled, no drawing or draw layer, no calibration, nothing painted; "verified" only after the third file completed |

The existing `geometry` and `fiducial` scenarios now also check the copied
limitation and description, for example: "Area: 0.972 cm²
(magnification-corrected) — Magnification-corrected (GEOMETRY). Valid only
for objects close to the central ray at the assumed depth in the patient.
Calibration description in the images: “SYNTHETIC MAGNIFICATION 1.11”."

### 2.3 Assertions changed (none weakened)

Compared with the 80.2 harness at `e472f36`:

1. **Strengthened: Copy of the Rectangle.** `BASIC_STEPS` now includes
   `copy-rectangle`. `run.mjs` already clicked it in every scenario, but
   80.2 never checked it.
2. **Strengthened: Copy text.**
   - Before, the expectation was built from the dialog's own text
     (`value — label`).
   - Now it is built independently: the oracle value, the manifest's label
     and the limitation.
   - The expected string changed because Copy now carries the limitation
     (F4).
3. **Strengthened: pending.**
   - Before: `pending: never verified before the load settles, never
     unavailable`, over 30 samples at 100 ms. The predicate accepted
     "verified" in any sample, so a premature verification could pass.
   - Now: event times against file completions (F5 table).
   - "Pending observed" can no longer be required, because the viewer shows
     no toolbar before its settle step. That requirement is replaced by a
     real in-flight window in which no calibration may appear.
4. **Strengthened: visible paints.** Before, they were only checked for
   format (`^\d+(\.\d+)? unit qualifier$`). That check is kept, and every
   visible label paint is now also checked numerically.
5. **Fixtures.** These are not expectation changes:
   - `make-dicom.mjs` writes Image Type `ORIGINAL\PRIMARY\AXIAL` for CT
     Image Storage (F1). It can omit SOP Class, Modality or Image Type.
   - `geometry` now has its Type 1C description, and its Copy expectation
     carries it.
   - `contradictory` now has a description. The first full run of this
     phase failed exactly these 2 checks: its dialogs showed
     `incompleteCalibration` instead of `contradictoryCalibration`, because
     the new Type 1C rule was reached first. That outcome is also fail
     closed. The fixture was completed so that the scenario still tests the
     contradiction it was written for. The final run is a complete re-run
     after that change.
6. **Wording only.** The focus-mode checks now say they use an emulated
   fullscreen. Their conditions are unchanged.

No expectation was relaxed. No scenario, step or check was removed, except
the replaced pending predicate (item 3). There is no XFAIL.

## 3. Changed files

The working tree is uncommitted. Line counts are from `git diff --numstat`
against `e472f36`.

| File | +/− | Change |
| --- | --- | --- |
| `DicomViewer.measurementPolicy.ts` | +111/−37 | F1 positive cross-sectional list and Image Type; F3 `sameSpacing`; F4 `incompleteCalibration`, `limitation`, Copy |
| `DicomViewer.labelGuard.ts` | +154/−27 | F2 read-back rewrite, `concealLayer`, attach/redraw/detach fail closed |
| `DicomViewer.tsx` | +6/−3 | the repaint after invalidation goes through `redrawLabelGuard` |
| `DicomViewer.measurementPolicy.spec.ts` | +288/−11 | F1, F3 and F4 tests; Image Type in the CT fixture; Type 1C descriptions |
| `DicomViewer.labelGuard.spec.ts` | +217 | F2 tests on real Konva |
| `DicomViewer.labelGuard.integration.spec.tsx` | +27 | F2 through the viewer; CT identity |
| `DicomViewer.spec.tsx`, `DicomViewer.measurementDialog.spec.tsx`, `DicomViewer.dwvLabel.spec.tsx` | +4, +4, +8 | CT identity in the fixtures |
| `docs/issue-80/verify/manifest.mjs` | +66/−6 | 13 scenarios, Copy label and limitation, `copy-rectangle`, fixture descriptions |
| `docs/issue-80/verify/run.mjs` | +157/−20 | label, file and toolbar recorders; draw-pending; guard break and recover |
| `docs/issue-80/verify/check.mjs` | +87/−13 | numeric label check, event-based pending, Copy oracle, guard checks, emulated-fullscreen naming |
| `docs/issue-80/verify/make-dicom.mjs` | +11/−5 | Image Type; SOP Class and Modality can be omitted |
| `docs/issue-80/verify/README.md` | +22/−5 | the above, emulated fullscreen, isolation scope |
| `docs/issue-80/verify/summarize.mjs` | new | sanitized per-run summary (reproducible) |
| `docs/issue-80/REPORT-80.2.1.md` | new | this report |
| `docs/issue-80/results/80.2.1/` | new | `COMMANDS.md`, `check-report.json`, `check-report-run1-failures.json`, `summary.json`, `orphans-diagnostic.json` |

There are no new binaries and no DICOM files: the fixtures are generated per
run. There is no personal data and no local path, and all line endings are
LF.

## 4. Limitations and risks

- **Supported images.** Patient-plane measurements are now limited to
  single-frame CT (Image Type Value 3 AXIAL), MR (not PROJECTION IMAGE) and
  PET.
  - Data outside this list becomes unavailable, where before it was
    measured. Examples: vendor CT reformats labelled with another Value 3,
    Enhanced or Legacy Converted objects, NM, US, Secondary Capture.
  - This is deliberate (fail closed). Each extension needs its own review
    against PS3.3.
- **CT AXIAL Value 3.** It is accepted as a cross-sectional plane in any
  orientation, as PS3.3 defines it. The plane's geometry is still verified.
- **Incomplete-load drawing.** It cannot be exercised in the browser,
  because the viewer enables its tools only after dwv's `loadend`. If that
  load design changes, a pending verification with drawings becomes
  reachable in the browser. It is unit and integration tested today.
- **Guard and Konva visibility.**
  - The guard now owns the draw layers' Konva visibility. dwv 0.35 never
    sets it (checked in `dwv.min.js`). A future dwv that does would need a
    review.
  - A layer concealed by a persistent failure stays hidden until a fully
    guarded paint. Its drawings are then not visible: deliberate, because
    nothing unverified is shown.
- **Fullscreen.** Real headed fullscreen acceptance is still to be done
  manually.
- **Earlier limitations.** These from `REPORT-80.2.md` §4 still apply:
  - the #68 `scaleDrawStyles` patch;
  - no values while pending;
  - dwv's duplicate or missing Instance Numbers;
  - single-line notes in the dialog;
  - a mock API and fake sign-in for the private viewer;
  - the AddPatient flake;
  - the repository is not Prettier-clean.

## 5. Addendum — F1.1: Image Type Values 1 and 2

The independent review of `8f4a4b2` confirmed F1–F5. It found one residual
issue: Image Type Values 1 and 2 were only required to be non-empty. As a
result, `BOGUS\PRIMARY\AXIAL` and `ORIGINAL\BOGUS\AXIAL` were classified as
patient-plane.

**Fix** (`DicomViewer.measurementPolicy.ts`, `IMAGE_TYPE_VALUE_1/2` :277,
check at :302). The fix follows PS3.3 C.7.6.1.1.2:
- Value 1 must be ORIGINAL or DERIVED;
- Value 2 must be PRIMARY or SECONDARY;
- any other value, a missing one, or an empty one is `unsupportedImageType`.

The existing normalization (trim, upper case) is kept, and so is the Value 3
logic for CT, MR and PET. Nothing else changed.

**Tests** (spec :899, "F1.1"):
- invalid Value 1, invalid Value 2, both invalid, swapped, empty Value 2,
  partial term (CT);
- invalid Values 1 and 2 for MR and PET;
- all four valid combinations, each for CT, MR and PET;
- normalization;
- one malformed instance disables the whole volume.

With the policy of `8f4a4b2`, 10 of the new tests fail.

**Browser.** Four scenarios were appended to the manifest
(`ctImageTypeBogus1`, `ctImageTypeBogus2`, `mrImageTypeBogus1`,
`ctDerivedSecondary`). The full manifest then gives:
- 54 of 54 runs;
- 4251 of 4251 checks passed, 0 failed, 0 XFAIL.

The evidence is in `results/80.2.1-F1.1/`.

**Limitation.** Values 1 and 2 are checked against the general Image Type
terms of C.7.6.1.1.2, for all three modalities. Any narrower per-IOD rules on
Values 1 and 2 are not enforced beyond that.
