# Issue #81 Phase 81.4c: owner's manual acceptance

**Branch:** `feat/81-dicom-annotation-persistence`. **Date of acceptance:** 2026-12-18.

**Branch HEAD during acceptance:** `49d9573d44e5da3140973138cf4c72dc43f3fc2e`, the Phase 81.4b hand-over, and HEAD before this record was written. Its application code is that of `d57ec4b`, the code under test in 81.4b: the later commits changed only tests, scripts and documents.

**Builds used:** the local acceptance builds prepared in Phase 81.4b (ACCEPTANCE-81.4 §1): `dist/81.4b/gui-enabled`, `dist/81.4b/gui-disabled` and `dist/81.4b/be`.

**Scope:** recording the owner's verdict. This phase changes no code, tests or scripts.

## 1. Verdict

**PASS**, by the owner.

The owner ran the checklist in [ACCEPTANCE-81.4](ACCEPTANCE-81.4.md) §3 on the local stack. All **26 of 26** steps passed: steps 1–24 with `gui-enabled`, steps 25–26 with `gui-disabled`. The result comes from the owner's completed run. This record does not include per-step notes or screenshots.

## 2. What the PASS covers

- **Covered:** functional acceptance of #81 for controlled use. The run used synthetic images and accounts, a local Keycloak container, the `childbex_81_disposable` database and Chrome.
- **Not covered:** clinical approval. Saving annotations stays off by default.

## 3. Observation during acceptance: messages for saving and recovery

The owner found that some saving and recovery messages are hard to notice, although they behave correctly. They do not always tell the user what to do next. This UX follow-up is tracked in [#119](https://github.com/Rudchyk/childbex/issues/119), which gives these examples:

- The notice "Annotations in this viewer are temporary and are not saved." takes up permanent space but reads like a passive banner.
- **Retry**, **Use saved version**, **Keep mine**, **Show** and **Discard my change** are easy to miss.
- **Your session has ended** and **Signed in with a different account** behave correctly, but they appear outside the usual ChildBEx layout.

**This does not block #81.** #119 records it as a UX improvement and says it is not a defect of #81. It is to be done separately, after #81 is stable and merged. Nothing from #119 is implemented on this branch.

## 4. Unchanged

**Release gates.** These do not block the functional completion of #81. They **do block clinical enablement**:

| Gate | Content | Status |
|---|---|---|
| [#116](https://github.com/Rudchyk/childbex/issues/116) | Production Keycloak redirects; sleep and resume | Open |
| [#117](https://github.com/Rudchyk/childbex/issues/117) | Recovery of unsaved votes and comments | Open |
| #80 | A physician accepts the wording of the measurements | Open |
| F25 | Progressive loading with exact-byte SHA-256 verification | Open |

- **Purge:** deleting annotations permanently stays disabled.
- **Limits:** the limits in [REPORT-81.4b](REPORT-81.4b.md) §6 still apply.
- **Earlier evidence:** the evidence of 81.4a and 81.4b is unchanged, including its failures.

**NOT RUN:** production Keycloak, HTTPS and proxy; sleep and resume; other browsers; real images; purge.

## 5. Remaining for #81

No acceptance step is left. A PR and a merge into `main` each need a separate GO. #119 follows after #81.
