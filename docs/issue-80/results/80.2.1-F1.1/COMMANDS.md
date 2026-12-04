# Issue #80 — Phase 80.2.1 F1.1: commands and results

These checks ran locally on `fix/80-dicom-measurement-calibration`, with the
F1.1 change applied on top of the reviewed HEAD `8f4a4b2`. Only synthetic
data was used. `<out>` is any scratch directory outside the repository.

## Unit, lint, typecheck, build

| Command | Result |
| --- | --- |
| `npx jest -c apps/gui/jest.config.ts DicomViewer.measurementPolicy` | 155/155 passed. 16 tests are new; with the policy of `8f4a4b2` restored, 10 of the new tests fail. |
| `npx jest -c apps/gui/jest.config.ts DicomViewer` | 21 suites, 848/848 passed on three consecutive runs. The first run had 1 transient failure that did not reproduce, and its name was not captured. |
| `npx nx run gui:lint --skip-nx-cache` | 0 errors, 97 warnings (unchanged). |
| `npx nx run gui:typecheck --skip-nx-cache` | passed |
| `npx nx run gui:build --skip-nx-cache` | passed. The browser run below used this build. |

## Real dwv in the production build (headless Chrome)

These are the same commands as `../80.2.1/COMMANDS.md`, on the whole manifest.
Four F1.1 scenarios were added at the end of the manifest, so the earlier
scenarios keep their UIDs:
- `ctImageTypeBogus1` (`BOGUS\PRIMARY\AXIAL`);
- `ctImageTypeBogus2` (`ORIGINAL\BOGUS\AXIAL`);
- `mrImageTypeBogus1` (`BOGUS\PRIMARY\M`);
- `ctDerivedSecondary` (`DERIVED\SECONDARY\AXIAL`, valid).

**Result:** 54 of 54 runs recorded (52 scenarios), with no driver error. There
were 4251 checks: **4251 passed, 0 failed, 0 XFAIL**.
- The three malformed scenarios show "Measurement unavailable", with
  `unsupportedImageType` in the dialog and nothing copied.
- `ctDerivedSecondary` is verified at 0.8 × 0.5 mm/px. Its Ruler shows
  37.5 mm on the canvas, in the dialog and in Copy.

## Files

| File | Content |
| --- | --- |
| `check-report.json` | Every check of `check.mjs`, with its detail. |
| `summary.json` | The per-run summary written by `summarize.mjs`. |
