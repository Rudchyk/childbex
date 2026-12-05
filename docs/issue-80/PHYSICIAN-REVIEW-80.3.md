# Issue #80 — Phase 80.3: physician review of D5 and E6

For: the physician reviewing the wording of measurement limitations (D5)
and unavailable reasons (E6) in the DICOM viewer. Synthetic data only.

The texts below are **extracted verbatim from the production policy**
(`DicomViewer.measurementPolicy.ts`, code of `1944c35`) by a script, not
retyped. Each row names a synthetic scenario that shows it. Open the
scenario with `docs/issue-80/verify/open.mjs` (see `REPORT-80.3.md` §4),
draw a Ruler, open its dialog (double-click the label), and press Copy.

For each row, the physician fills in:
- **Clear**: Y / N;
- **Accurate**: Y / N;
- **No diagnosis implied**: Y / N;
- **Comment**: optional.

Nothing here is pre-filled. A row stays NOT TESTED until the physician
completes it.

## D5 — calibrations that are not a size in the patient

Each calibration appears in four places:
- the **toolbar**;
- the **label suffix** on the canvas;
- the **dialog** (its label and detail);
- **Copy** (value, the calibration label, and the limitation).

| # | Basis | Toolbar | Label suffix | Dialog label | Dialog detail | Copy limitation | Shown in | Clear | Accurate | No diagnosis implied | Comment |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D5.1 | patient | mm · 0.2 × 0.2 mm/px | — | Calibrated (Pixel Spacing) | From the Pixel Spacing (0028,0030) of every loaded image, verified against the spacing the viewer measured with: a size in the patient’s image plane. Zoom, pan and screen resolution do not change it. | — (none) | patient (public), mrPatient (public), tinyPatient (public), guardFailure (public), mixedPresence (public), subset (public), successive (public), privatePatient (private), privateDrawPending (private), ctDerivedSecondary (public), petPatient (public) | | | | |
| D5.2 | detector | mm at detector plane | (detector plane) | At detector plane, not corrected for magnification | From the Imager Pixel Spacing (0018,1164): a size at the detector plane, not corrected for geometric magnification. Not a size in the patient. | At the detector plane: not corrected for geometric magnification, not a size in the patient. | detector (public), detectorPsEqual (public) | | | | |
| D5.3 | geometry | mm · magnification-corrected | (magnification-corrected) | Magnification-corrected (GEOMETRY) | The Pixel Spacing was corrected for an assumed or known geometric magnification at an unspecified depth in the patient (Pixel Spacing Calibration Type GEOMETRY): valid only for objects close to the central ray and at that depth. Calibration description in the images: “SYNTHETIC MAGNIFICATION 1.11”. | Valid only for objects close to the central ray at the assumed depth in the patient. Calibration description in the images: “SYNTHETIC MAGNIFICATION 1.11”. | geometry (public) | | | | |
| D5.4 | fiducial | mm · fiducial-calibrated | (fiducial-calibrated) | Calibrated against a fiducial (FIDUCIAL) | The Pixel Spacing was calibrated against an object of known size in the image (Pixel Spacing Calibration Type FIDUCIAL): valid only for objects close to the central ray and at the depth of that object. Calibration description in the images: “SYNTHETIC BALL”. | Valid only for objects close to the central ray at the depth of the fiducial. Calibration description in the images: “SYNTHETIC BALL”. | fiducial (public) | | | | |
| D5.5 | scannedFilm | mm on scanned film | (on scanned film) | On scanned film (Nominal Scanned Pixel Spacing) | From the Nominal Scanned Pixel Spacing (0018,2010) of digitized film: a size on the film, not in the patient. | A size on the scanned film, not in the patient. | scannedFilm (public) | | | | |
| D5.6 | scannedMedia | mm on scanned media | (on scanned media) | On scanned media (Nominal Scanned Pixel Spacing) | From the Nominal Scanned Pixel Spacing (0018,2010): a size on the scanned medium, not in the patient. The images do not state that the medium is film. | A size on the scanned medium (not stated to be film), not in the patient. | scannedMedia (public) | | | | |
| D5.7 | pixel | Not calibrated (pixels) | — | Not calibrated (image pixels) | The images have no pixel spacing: the value is in image pixels, not millimetres. | Image pixels, not millimetres. | pixels (public) | | | | |

Notes on D5:
- **Description text.** In GEOMETRY and FIDUCIAL, the text after
  "Calibration description in the images:" comes from the images
  themselves. The synthetic fixtures use `SYNTHETIC MAGNIFICATION 1.11`
  and `SYNTHETIC BALL`.
- **Toolbar spacing.** The toolbar of `patient` shows the volume's own
  spacing; 0.2 × 0.2 above is only an example.
- **The `pixel` basis** (no pixel spacing at all): values are shown in
  image pixels (px, px²), never in mm. It is shown in the `pixels`
  scenario.

## E6 — unavailable reasons

When measurement is unavailable:
- the toolbar shows **Measurement unavailable**, and its tooltip is the reason;
- the dialog shows the reason, with no value;
- Copy is disabled.

While images are loading, the toolbar shows
**Verifying calibration…**.

| # | Code | Reason (verbatim) | Shown in | Clear | Accurate | No diagnosis implied | Comment |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E6.1 | `pending` | The calibration is verified once every requested image has loaded: no measurement is shown until then. | privateDrawPending (private), while loading | | | | |
| E6.2 | `noImages` | No images are loaded. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.3 | `incompleteLoad` | Not every requested image could be loaded, so the calibration of this volume cannot be verified. | projectionStack (public), privateFailedFile (private), privateMixedPresence (private) | | | | |
| E6.4 | `loadErrors` | The viewer reported errors while loading these images (for example duplicate or missing Instance Numbers), so their calibration cannot be verified. | dupInstance (public), dupInstanceMixed (public), noInstance (public) | | | | |
| E6.5 | `instanceMismatch` | The loaded images could not be matched one to one with their DICOM headers (missing or duplicate SOP Instance UIDs). | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.6 | `mixedCalibration` | The calibration differs between the loaded images, or is present in only some of them: measurements are off for the whole volume. | mixedTiny (public), mixed (public), mixedReversed (public), mixedFirstOdd (public), privateMixed (private) | | | | |
| E6.7 | `invalidSpacing` | The pixel spacing in the DICOM header is malformed: it must be exactly two positive numbers. | psNegative (public), psUnit (public), psOne (public), psThree (public) | | | | |
| E6.8 | `aspectRatioOnly` | The images have only a Pixel Aspect Ratio: the proportions of a pixel, not a physical size. | aspectOnly (public) | | | | |
| E6.9 | `contradictoryCalibration` | The calibration attributes of these images contradict each other. | contradictory (public) | | | | |
| E6.10 | `unknownProvenance` | The images do not state how their Pixel Spacing was obtained, so it cannot be presented as a physical size. | unknownSopClass (public), noSopClass (public), noModality (public), scPlane (public), projectionPsOnly (public), noPlanePs (public), unknownCalibrationType (public) | | | | |
| E6.11 | `multiframe` | Measurements on multi-frame images are not supported. | multiframe (public) | | | | |
| E6.12 | `unsupportedGeometry` | The image geometry of these images is not supported for measurements. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.13 | `unsupportedImageType` | Measurements in the patient are supported only for single-frame CT, MR and PET cross-sectional images whose SOP Class, Modality and Image Type agree. | ctNoImageType (public), ctImageTypeBogus1 (public), ctImageTypeBogus2 (public), mrImageTypeBogus1 (public) | | | | |
| E6.14 | `localizer` | These are localizer (scout) images: a projection, so their Pixel Spacing is not a size in the patient. | ctLocalizer (public) | | | | |
| E6.15 | `incompleteCalibration` | The Pixel Spacing calibration of these images is incomplete: a Pixel Spacing Calibration Type requires its Pixel Spacing Calibration Description, and a description requires its type (DICOM PS3.3 Table 10-10). | geometryNoDescription (public), descriptionNoType (public) | | | | |
| E6.16 | `notVerified` | The spacing the viewer measured with is not the verified calibration of these images. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.17 | `notLoaded` | The annotated image is not part of the volume loaded in this viewer. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.18 | `unsupportedView` | This drawing is not on an image in its acquisition plane, which is not supported for measurements. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.19 | `notComputed` | The viewer could not compute this measurement. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.20 | `unitMismatch` | The unit of this measurement could not be verified. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |
| E6.21 | `notMeasurement` | This annotation has no length or area measurement. | no browser scenario produces it (covered by unit tests); review the wording here | | | | |

## Physician sign-off

| Item | Value |
| --- | --- |
| Reviewer (name / role) | |
| Date | |
| D5 result | PASS / FAIL / NOT TESTED |
| E6 result | PASS / FAIL / NOT TESTED |
| Requested wording changes | |

The wording changes requested here are follow-ups. They are not
implemented as part of this acceptance.
