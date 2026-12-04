# Issue #80 — Phase 80.3: headed acceptance report

Branch `fix/80-dicom-measurement-calibration`. The production code is that
of `1944c35` (F1–F5 and F1.1, accepted in independent review). Phase 80.3
changes no production code: it adds the checklist
(`ACCEPTANCE-80.3.md`), headed support in the browser harness, and this
report. Only synthetic data was used. There was no merge or deployment.

**Status:**
- **Automated headed acceptance: complete.** It found no safety regression.
- **Manual technical acceptance: complete.** The owner performed B6, F4, G4
  and I4 by hand, guided by the independent reviewer; all four are PASS.
- **Technical acceptance: 37 of 39 criteria PASS, 0 FAIL, 2 NOT TESTED**
  (D5 and E6).
- **Physician wording review (D5, E6): pending.** It is deferred to a
  separate review and is **required before clinical use** (§5).

## 1. How the acceptance was run

- **Browser:** the production build in **visible Chrome 159** on Windows 11,
  on a 3840 × 2160 screen at 250 % scaling.
- **DPR 1 and 2 are real:** Chrome was launched with
  `--force-device-scale-factor`, so these are the browser's own device pixel
  ratio and not CDP emulation.
- **Fullscreen is real:** the browser's own Fullscreen API. The harness only
  records its calls and its `fullscreenchange` events.
- **Viewport:** the page's viewport is 1366 × 768 CSS px at both DPRs.
- **How the checks run:** the harness (`docs/issue-80/verify`, `HEADED=1`)
  drives the real mouse and keyboard input of the browser over CDP.
- **Expected values are calculated independently,** outside the app, from
  each drawing's image-pixel geometry and the fixture's spacing:
  - `length = √((Δx·cs)² + (Δy·rs)²)`;
  - `area = |Δx|·cs · |Δy|·rs`.

  Every visible label paint is compared with them: 5051 paints.
- **Scenarios:** the 54 scenarios of Phases 80.2 and 80.2.1 plus PET, in
  55 runs. Two scenarios run at both DPRs: `patient` (public viewer) and
  `privatePatient` (private viewer).

**Results** (`results/80.3/`):

| Run | Runs | Checks | Passed | Failed | XFAIL |
| --- | --- | --- | --- | --- | --- |
| Headed, first full run | 55 / 55 | 4484 | 4462 | 22 | 0 |
| Headed, final | 55 / 55 | 4528 | 4526 | 2 | 0 |
| Headed, re-run of `patient` | 2 | 597 | 597 | 0 | 0 |
| Headless regression | 55 / 55 | 4476 | 4476 | 0 | 0 |

**The first full headed run** failed 22 checks, all in `petPatient`: its synthetic PET lacked Series Date and Series Time (§3). The final run is a complete re-run after the fixture was completed.

**The two failures in the final headed run** are kept as recorded (4526 of 4528). Both are the browser refusing
real fullscreen to `patient@2`, with `TypeError: not granted`, because
another window had the foreground. This is not an app defect:
- the refusal is reproduced and explained in `results/80.3/COMMANDS.md`;
- the viewer kept its in-page focus mode, and every measurement check of
  that run passed;
- the targeted re-run was granted real fullscreen at both DPRs.

**What ran where:**
- **Public viewer** (`patient`, DPR 1 and 2), the full interaction set:
  - measuring and the dialog;
  - Copy, notes, end-point edit, undo and redo;
  - keys while the dialog is open;
  - zoom, pan, fit and 1:1;
  - resize;
  - slice changes;
  - focus mode with real fullscreen;
  - delete, undo and redo;
  - a Ruler between fixed image pixels.
- **Private viewer** (`privatePatient`, DPR 1 and 2): measuring, the
  dialog, Copy, focus mode with real fullscreen, slice change and back,
  the vote, and the pending-load checks.
- **Other private scenarios:** pending, failed file with vote, and mixed
  Series.
- **Every other scenario:** Ruler and Rectangle, both dialogs, and both
  Copies.

## 2. Acceptance criteria

The IDs are those of `ACCEPTANCE-80.3.md`. An **Owner** row is PASS only
when the owner has performed it. B6, F4, G4 and I4 were performed by the
owner, guided by the independent reviewer, and are recorded here as the
owner reported them. D5 and E6 need a physician and have not been performed.

### B. Measurement correctness

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| B1 | Ruler on the canvas = independent length | **PASS** | 319 Ruler step checks, 0 failed. `patient@1`: 37.5 mm; `@2`: 75 mm (a longer drawing at 1:1 device pixels). |
| B2 | Rectangle on the canvas = independent area (anisotropic) | **PASS** | 250 Rectangle step checks, 0 failed. `patient@1`: 7.5 cm²; `@2`: 30 cm². |
| B3 | Canvas = dialog = Copy, and the toolbar agrees | **PASS** | The dialog value equals both the independent value and the canvas; Copy equals the independent value, calibration and limitation. In every verified run, the toolbar shows the expected calibration. |
| B4 | The same image-pixel geometry gives the same value at DPR 1 and 2 | **PASS** | `fixed-geometry`: a Ruler from image (90, 60) to (170, 110). Same geometry at both DPRs (±0.05 px), and the same value, 56.65 mm. |
| B5 | Every label paint is checked | **PASS** | 5051 visible label paints, each equal to the independent value of its geometry at that paint. |
| B6 | Labels look legible and placed at DPR 1 and 2 | **PASS** | Owner, by hand: public viewer at DPR 1, public viewer at DPR 2, private viewer at DPR 2. |

### C. Supported cross-sectional images

| ID | Scenario | Result | Evidence |
| --- | --- | --- | --- |
| C1 | CT `patient` | **PASS** | `mm · 0.8 × 0.5 mm/px`, public and private, DPR 1 and 2. |
| C2 | MR `mrPatient` | **PASS** | `mm · 0.8 × 0.5 mm/px`; Ruler 37.5 mm on the canvas, in the dialog and in Copy. |
| C3 | PET `petPatient` | **PASS** | `mm · 0.8 × 0.5 mm/px`; Ruler 37.5 mm. See the limitation in §3. |
| C4 | CT `DERIVED\SECONDARY\AXIAL` | **PASS** | Verified; Ruler 37.5 mm. |

### D. Not a size in the patient: labelled, with the limitation

| ID | Scenario | Result | Evidence (Ruler; Copy) |
| --- | --- | --- | --- |
| D1 | `detector` | **PASS** | `22.5 mm (detector plane)`; Copy: "At the detector plane: not corrected for geometric magnification, not a size in the patient." |
| D2 | `geometry` | **PASS** | `13.5 mm (magnification-corrected)`; the GEOMETRY limitation and “SYNTHETIC MAGNIFICATION 1.11”. |
| D3 | `fiducial` | **PASS** | `18.75 mm (fiducial-calibrated)`; the FIDUCIAL limitation and “SYNTHETIC BALL”. |
| D4 | `scannedFilm`, `scannedMedia` | **PASS** | `22.5 mm (on scanned film)` / `(on scanned media)`, each with its limitation. |
| D5 | A physician reads every limitation text | **NOT TESTED** | Deferred to the physician wording review (`PHYSICIAN-REVIEW-80.3.md`); required before clinical use. |

### E. Fail closed: no mm anywhere

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| E1–E5 | Missing, malformed, unknown, contradictory, incomplete and mixed calibration | **PASS** | In 32 unavailable runs: the toolbar shows "Measurement unavailable"; the dialog has the expected code, no value and no calibration badge; Copy is disabled and nothing is copied. Every visible paint is the policy's. Three Series dwv cannot display show no tools and no draw layer. |
| E6 | A physician reads every unavailable reason | **NOT TESTED** | Deferred to the physician wording review (`PHYSICIAN-REVIEW-80.3.md`); required before clinical use. |

### F. Viewing and navigation (invariance)

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| F1 | Zoom, pan, fit, 1:1 | **PASS** | Each keeps the same image geometry (±0.05 px) and the same text, at DPR 1 and 2. |
| F2 | Window resize | **PASS** | The real window was resized to a 1100 × 680 viewport and back. Same geometry and text, at DPR 1 and 2. |
| F3 | Slice change and back | **PASS** | On another instance, the first slice's drawings are hidden; back on the first, they are shown. A Ruler drawn on the other slice is measured there. |
| F4 | Zoom, pan and resize by hand, with no stale or un-guarded flash | **PASS** | Owner, by hand with a real mouse or touchpad. Automated: every visible paint during these steps is the policy's and equals the independent value. |

### G. Focus mode and real fullscreen

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| G1 | Focus mode enters real fullscreen | **PASS** (see note) | `request → granted → real:on` for `patient` and `privatePatient` at DPR 1 and 2. In the final run, `patient@2` was refused by the browser (window not in front; §1); it was granted in the re-run. |
| G2 | The dialog is visible inside fullscreen, with the same value | **PASS** | The dialog is inside the fullscreen element and not covered; its value equals the independent value and the canvas. The same `patient@2` exception and re-run apply. |
| G3 | Leaving fullscreen keeps the values | **PASS** | `focus-exit`: fullscreen left (`real:off`); same geometry and text. |
| G4 | Real fullscreen with Esc and F11 by hand, and its look | **PASS** | Owner, by hand. |

### H. Editing

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| H1 | Note editing | **PASS** | On the canvas the label becomes `75 mm` and, on its own line, `Note: Lesion A`; the dialog explains notes. Copy does **not** include the note: it is `Length: 75 mm — Calibrated (Pixel Spacing)` (`note-copy: no note copied`, and Copy = value, calibration and limitation). |
| H2 | End-point edit, undo, redo | **PASS** | The geometry changed and the value followed; undo restored the drawn geometry, and redo the edited one. |
| H3 | Delete, then undo and redo | **PASS** | The Rectangle was removed, and its label was not painted again (no orphan). Undo brought it back with the same geometry and text; redo removed it again. |

### I. Regressions and keyboard

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| I1 | #70/#76: the review panel's vote | **PASS** | `privatePatient` (DPR 1 and 2) and `privateFailedFile`: one vote saved per run, with its precondition, and no vote request in any other run. |
| I2 | Keys while the dialog is open | **PASS** | Delete, Backspace, Ctrl+Z and Ctrl+↑/↓ changed no drawing and no slice; the dialog stayed open. |
| I3 | #77: no browser prompt | **PASS** | 0 prompts in all 52 displayed runs. |
| I4 | Typing a note by hand | **PASS** | Owner, by hand with a real keyboard. |

### J. Series switching and loading

| ID | Criterion | Result | Evidence |
| --- | --- | --- | --- |
| J1 | No stale calibration after a Series switch | **PASS** | `successive`: the first Series was CT, verified at 0.8 × 0.5 mm/px. After Clean and a new import, the toolbar shows `mm at detector plane`, and Copy gives `22.5 mm (detector plane)` with its limitation. Nothing of the first Series remains. |
| J2 | No tools while files are in flight | **PASS** | `privateDrawPending`: with the first file loaded and its image shown, the Ruler was disabled; no draw layer, no drawing and no calibration. The tools came only after every file completed. |
| J3 | A failed or incomplete load is unavailable | **PASS** | `privateFailedFile`, `privateMixed` and `privateMixedPresence` are unavailable, never a partial volume. |

**Totals: 37 of 39 PASS, 0 FAIL, 2 NOT TESTED.**
- 33 automated criteria are PASS: B1–B5, C1–C4, D1–D4, E1–E5, F1–F3,
  G1–G3, H1–H3, I1–I3, J1–J3.
- 4 owner criteria are PASS: B6, F4, G4, I4.
- 0 are FAIL.
- 2 are NOT TESTED: D5 and E6, the physician wording review.

## 3. Observations and limitations

- **No safety regression was found.** No production code changed in this
  phase.
- **PET needs a complete PET Series.**
  - dwv 0.35 reads Series Date and Series Time (Type 1 in the PET Series
    Module) for every PT image. If they are missing, dwv cannot load the
    image, and the viewer shows "DICOM image stack could not be displayed",
    with no measurement (fail closed).
  - Real PET images carry both. The synthetic PET fixture now does too.
- **Drawings outside the image.** At DPR 2 and 1:1, the harness's Rectangle
  lies partly outside the image (negative image-pixel coordinates), and an
  area is still shown.
  - The value correctly follows the drawing's geometry and the spacing.
  - This has been the behaviour since 80.2, and is not part of #80's
    calibration.
  - **Follow-up improvement, not part of #80:** decide whether a drawing
    that extends outside the image bounds should be measured, refused or
    flagged. It is not implemented in #80.
- **Unfinished drawing.** A drawing whose pointer leaves the viewport
  before release stays an in-progress drawing. Its label shows "…" and never
  a value: the guard's placeholder, as designed.
- **Real fullscreen depends on window focus.** Chrome refuses real
  fullscreen to a window that is not in the foreground. In that case the
  viewer keeps its in-page focus mode, and the values are unchanged.
- **Private-viewer coverage.** Notes, end-point edit, undo and redo, zoom,
  pan, fit, resize, delete, keys while the dialog is open, and the
  fixed-geometry Ruler ran in the public viewer only.
  Both viewers share the same viewer component and policy, and the private
  viewer's own checks all passed.
- **Earlier limitations still apply:** `REPORT-80.2.1.md` §4 and §5.

## 4. Owner guide: the checks that need a person

Start the build and server as in `results/80.3/COMMANDS.md`. Then open each
scenario in a visible window with:

```sh
node docs/issue-80/verify/open.mjs http://localhost:4380 <out> <scenario> <dpr>
```

The window is not instrumented, its DPR is real, and it stays open for you.
Use the default DPR 2.5 of this screen as a third DPR if you wish.

| ID | Open | What to do | PASS if |
| --- | --- | --- | --- |
| B6 | `patient` 1, then 2; `privatePatient` 2 | Draw a Ruler and a Rectangle; zoom in and out. | The labels are sharp and legible, beside their drawing, and never cover the end points. |
| D5 | `detector`, `geometry`, `fiducial`, `scannedFilm`, `scannedMedia` | Open the dialog of a Ruler, press Copy, and paste into an editor. | A physician finds each limitation clear and correct, and none suggests a diagnosis. |
| E6 | `ctLocalizer`, `ctImageTypeBogus1`, `scPlane`, `contradictory`, `mixedTiny`, `geometryNoDescription`, `privateFailedFile` | Draw, then open the dialog. | A physician understands each reason, and no mm value appears anywhere. |
| F4 | `patient` 2 | Use a real mouse or touchpad: zoom, pan, resize the window, drag an end point. | No stale value, no px value and no unlabelled value ever flashes. |
| G4 | `patient` 2, `privatePatient` 1 | Focus mode; leave with Esc; enter again, leave with the focus button; try F11. | Fullscreen is real, the dialog works inside it, and the values are unchanged after leaving. |
| I4 | `patient` 1 | Open the dialog, then Edit label; type a note with real keys, including Delete, Backspace and arrows; save. | The drawing and slice are unchanged, and the note is shown on the canvas on its own line, prefixed `Note:`. Copy contains only the measurement, its calibration and any limitation, **without** the note. |

**Physician review (D5, E6).** `PHYSICIAN-REVIEW-80.3.md` lists every
limitation and unavailable-reason text. They were extracted verbatim from
the production policy, each with the synthetic scenario that shows it, and
empty columns for the physician. Nothing in it is pre-filled.

**Manual acceptance.** The independent reviewer guided the owner through
the manual checks. The owner reported B6 (public DPR 1, public DPR 2,
private DPR 2), F4, G4 and I4 as PASS, and they are recorded in §2 as
reported. D5 and E6 remain NOT TESTED.

## 5. Sign-off

| Item | Value |
| --- | --- |
| Automated headed acceptance | Complete. 33 PASS, 0 FAIL. The original results are kept as recorded (§1). |
| Manual technical acceptance | B6, F4, G4, I4: PASS, performed by the owner, guided by the independent reviewer. |
| Technical acceptance | **37 of 39 PASS, 0 FAIL, 2 NOT TESTED (D5, E6).** |
| Physician wording review | D5, E6: **NOT TESTED. Pending, required before clinical use.** |
| Safety regression | None found |
| Issue #80 | Remains open. A PR to `main` is created for review; no merge or deployment. |

### Follow-ups

| Follow-up | Status |
| --- | --- |
| **Physician wording review (D5, E6).** A physician reviews every limitation and unavailable-reason text in `PHYSICIAN-REVIEW-80.3.md` and signs it. | **Pending. Required before clinical use.** Not part of the technical completion of #80. |
| **Drawings outside the image bounds** (§3): decide whether they are measured, refused or flagged. | Follow-up improvement, not part of #80. |
