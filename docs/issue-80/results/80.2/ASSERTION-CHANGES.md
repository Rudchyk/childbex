# Issue #80 — Phase 80.2: browser assertion changes

The first full browser run (on the 80.2 build) failed 186 of 2495 checks. No
policy code was changed in response. Every failure was traced to the
behaviour of dwv 0.35.1 or of existing ChildBEx code, observed in the real
browser, before an expectation was changed. This file lists each change:
- the original expectation;
- the corrected one;
- what dwv or the application actually does;
- why the safety criteria were not weakened.

The safety criteria, unchanged throughout (`check.mjs`):
- a value is shown only for a verified volume, and only the oracle's value;
- every visible paint and every first-shown layer carries only the policy's
  text;
- canvas, dialog, Copy and toolbar agree;
- every unavailable case shows `Measurement unavailable` everywhere, with no
  Copy and no calibration;
- no run, step or record may be missing;
- there is no XFAIL.

## 1. Pixel Spacing `0\0.5`, `Infinity\0.5`, `abc\0.5`

- **Original:** loaded, drawn and measured; expected `invalidSpacing`.
- **Actual dwv:** it does not display these Series. The tools stay disabled
  and the run timed out waiting for them.
- **Corrected:** `notDisplayed: true`. Each run asserts:
  - the tools are disabled;
  - there is no draw layer and no calibration claim;
  - the viewer says why;
  - nothing at all was painted on a draw layer;
  - no API request was made.
- **Why not weaker:** nothing can be drawn, so nothing can be measured. The
  policy's own `invalidSpacing` for these values is unit-tested
  (`measurementPolicy.spec.ts`). The other invalid forms dwv does display
  (negative, with a unit, one value, three values) are still drawn and must
  show unavailable.

## 2. Projection and scanned images without Image Position

These are `detector`, `detectorPsEqual`, `geometry`, `fiducial`,
`scannedFilm`, `scannedMedia`, `projectionPsOnly`, `noPlanePs`,
`contradictory` and `unknownCalibrationType`.

- **Original:** two images each (three for `noPlanePs`); each expected its
  provenance's outcome.
- **Actual dwv:** without Image Position every image is at the same origin,
  and dwv refuses the second one ("Cannot append same origin twice"). That
  is a failed item, so the policy correctly gave `incompleteLoad` for all of
  them, and the provenance logic was never exercised.
- **Corrected:** one image each, the realistic form of a projection or
  scanned image; the expected outcomes are unchanged. A new scenario,
  `projectionStack`, keeps two such images and requires `incompleteLoad`.
- **Why not weaker:** every original expectation is now actually tested, and
  the multi-image case still has to fail closed.

## 3. Duplicate or missing Instance Numbers

These are `dupInstance`, `dupInstanceMixed` and `noInstance`.

- **Original:** `instanceMismatch` (`dupInstanceMixed`: `instanceMismatch` or
  `mixedCalibration`).
- **Actual dwv:** it merges these images by Instance Number and reports
  errors for them after storing them. The existing load account
  (`DicomViewer.loadAccount`) counts those errors, so the policy stops at
  `loadErrors`, its earlier check, before the per-instance UID comparison.
  The viewer shows "DICOM details incomplete … dwv then reported errors".
- **Corrected:** exactly `loadErrors` for all three, so `dupInstanceMixed`
  now admits one code instead of two.
- **Why not weaker:** the whole volume is still unavailable on every
  surface, and the expectation is narrower. The UID comparison, which these
  runs never reach, is covered without dwv's error events in
  `measurementPolicy.spec.ts` ("R4") and `DicomViewer.spec.tsx`.

## 4. With and without Pixel Spacing in one Series

- **Original (`mixedPresence`, public):** loaded as one stack;
  `mixedCalibration`.
- **Actual (public):** the existing local import never combines these
  images. It lists the Series in two parts ("they differ in Pixel spacing")
  and loads nothing until a part is opened.
- **Corrected (public):** the run opens "part 1 of 2", a deliberately
  selected complete subset that the brief requires to be distinguishable.
  It must be verified (patient plane, 0.8 × 0.5 mm), and the image drawn on
  must be 1 or 3, never 2, the image without spacing.
- **Added (`privateMixedPresence`):** the private Series review does not
  split the Series.
  - **Actual dwv:** it refuses to stack the image without spacing ("Only 2
    of 3 images of this series are loaded"), a failed item.
  - **Expected:** exactly `incompleteLoad`.
- **Why not weaker:** a volume mixing the two is never measurable on any
  path. The only verified outcome is a homogeneous part the user explicitly
  opened, which the policy treats as a complete load of its own inputs.

## 5. Over-broad expectations narrowed

| Scenario | Original | Corrected (observed) |
| --- | --- | --- |
| `multiframe` | `multiframe`, `instanceMismatch` or `unsupportedGeometry` | `multiframe` |
| `privateFailedFile` | `incompleteLoad` or `loadErrors` | `incompleteLoad` |

## 6. The image drawn on

- **Original:** instance 1 for every scenario not stating one.
- **Actual dwv:** it first shows the image it decodes first.
  - In the private viewer, that is the file that arrives first:
    `privatePatient` (delays 1500/1000/200 ms) shows 3, and `privateMixed`
    shows 2.
  - In the public viewer, the local files decode concurrently, so it varies
    between runs: `psUnit` showed 3 once, and `mixed` showed 2.
- **Corrected:** the instance is pinned wherever the run controls it:
  - `subset`: 2;
  - `privatePatient`: 3;
  - `privateMixed`: 2;
  - `privateFailedFile`: 1, with delays added to make it so;
  - `privateMixedPresence`: 1;
  - `mixedPresence`: 1 or 3;
  - `projectionStack`: 1 or 2.

  Elsewhere any loaded image is admitted. A new check requires the same
  barcode at the end of the run.
- **Why not weaker:**
  - The barcode must still be read from the pixels, be a loaded image, and
    stay the same for the whole run.
  - The measurement oracle is independent of which image is shown: geometry
    in image pixels × the fixture's spacing.
  - The policy verifies the whole volume, not one image, and every image of
    a scenario has the same calibration.
  - Slice change and back still require another image and then the same one
    again.

## 7. Driver corrections (the checks were unchanged)

- **Slice change.**
  - **Original:** the driver clicked the viewport, then pressed
    Ctrl+Shift+ArrowUp.
  - **Actual:** with a draw tool selected, a plain click starts a dwv
    drawing, which then keeps the arrow keys. This is pre-existing dwv input
    behaviour (reproduced with the Rectangle tool in a separate probe). From
    the top slice, ArrowUp does nothing anyway.
  - **Corrected:** no focus click (dwv listens for keys on the window); up,
    or down when the first image is the last; back the other way.
- **Vote (#70/#76).**
  - **Original:** the driver looked for a button named "normal" and never
    found it, so the vote check failed.
  - **Actual:** the review panel has radio options and a "Vote" button
    ("Normal" is preselected).
  - **Corrected:** click "Vote". The check is unchanged: exactly one vote,
    with its precondition.
- **Successive loads.**
  - **Original:** after Clean, the driver looked for the file input.
  - **Actual:** Clean returns to the imported Series list (existing
    behaviour), which has "Choose other files".
  - **Corrected:** click it, then import.
  - The end step had also asked for the first Series' drawings and
    expectation. A new load removes those by design, so the end step now
    checks the second Series' drawing against the second Series'
    expectation.
- A driver error now saves a screenshot, for diagnosis.

## Final result

- 37 of 37 mandatory runs recorded.
- All checks pass: 0 failed, 0 XFAIL, and no missing scenario, step or
  record.
- Counts: `COMMANDS.md`; checks: `check-report.json`; per-run summary:
  `summary.json`.
