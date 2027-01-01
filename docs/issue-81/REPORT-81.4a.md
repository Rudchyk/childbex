> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #81 Phase 81.4a: automated end-to-end acceptance

> **Archive note (2026-12-18).** The evidence of this phase (`results/81.4a/`), including the three failed assertions, is no longer in the working tree. It is preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); the links below point there. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The scripts of this phase moved from `docs/issue-81/verify-81.4a/` to [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/): `run.mjs` is now `persistence.mjs`; `disabled.mjs` and `workstation.mjs` keep their names.

**Branch:** `feat/81-dicom-annotation-persistence`. **Code under test:** `b9df08c` (no product code changed in this phase). **Date:** 2026-12-16.

**Scope:** tests, scripts and documents only. No PR, merge, deployment or clinical enablement.

## 1. Result

Saving annotations works end to end. Three faults around sign-in and logout were found. They are **not fixed** here, because this phase tests only.

| Part | Result | Evidence |
|---|---|---|
| End-to-end matrix, persistence on | **73 of 76 PASS, 3 FAIL** (findings 1–3) | [e2e.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/e2e.json) |
| Persistence off, and #83/#100 loading | 29 of 29 PASS | [disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/disabled.json) |
| #82 browser regression, headed, DPR 1 and 2 | 104 of 104 PASS | [issue-82-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/issue-82-headed.json) |
| #80 browser regression, headed, every scenario at DPR 1 and 2 | 8188 of 8192 PASS, **4 FAIL** in the full run; the same checks pass when repeated alone (§5) | [issue-80-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/issue-80-headed.json), [fullscreen](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/issue-80-headed-fullscreen.json) |
| Annotation suites on PostgreSQL | 57 of 57 PASS | [postgres-annotation.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/postgres-annotation.json) |
| Dataset snapshot suite on PostgreSQL, with one new test | 26 of 26 PASS | [postgres-snapshot.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/postgres-snapshot.json) |

## 2. Findings

### Finding 1: logout from a Series page sometimes does not log out

- **What happens:** the user presses logout on a page that needs a sign-in and stays signed in. In the final run this happened in 3 of 8 attempts.
- **Why it matters:** on a shared computer the next person continues under the first person's account.
- **Cause, from the code:** `AuthProvider.logout` clears the session before it calls Keycloak. `ProtectedRoute` sees no session and starts a sign-in at the same moment. If that navigation wins, the still open Keycloak session signs the user in again.
- **Origin:** not #81. The #100 build (`e596e3b`) showed it in 2 of 6 attempts, and both files are unchanged since. The code before #100 did not clear the session first; it was not measured.
- Logout from a public page worked (one attempt).

### Finding 2: if the session ends with an unsaved annotation, the annotation is lost

- **What happens:** the session ends while a change is not saved yet (here: ended by an administrator, then the token expired). The Viewer is replaced by "Redirecting to login…" and the browser asks whether to leave.
  - **Leave:** the page is replaced by the sign-in, so drafts kept in memory are gone.
  - **Stay:** the page keeps showing "Redirecting to login…". There is no drawing, no Retry and no way back ([screenshot](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/E14-session-ended-unsaved.png)).
- **What holds:** nothing wrong is stored, nothing is called saved, and annotations saved before are shown after the next sign-in.
- **Cause:** the same `ProtectedRoute`. The retry after a new sign-in, built in 81.3b.1 (F20), is therefore not reachable in this situation: the sign-in reloads the page.
- **Origin:** the route behaviour is older than #81, but the effect on annotations belongs to #81.

### Finding 3: if the sign-in server answers late, the page stays empty

- **What happens:** with no answer from Keycloak for more than 10 seconds at page load, only a loading bar is shown, without a message. It does not recover when Keycloak answers again. A manual reload works.
- **Cause:** `initKeycloak()` fails with a timeout; `AuthProvider` does not handle it and never becomes ready.
- **Origin:** not #81. The #100 build does the same in the same test.
- It also happened twice without being provoked, while other test runs kept this computer busy.

### Decision needed

1. Findings 1 and 3: fix in a separate sign-in issue. I recommend making **finding 1 a gate before clinical enablement**.
2. Finding 2: fix in #81, or accept it for the controlled functional acceptance. I recommend fixing it before clinical enablement. It touches the same code as finding 1.

## 3. What was real and what was simulated

| Part | End-to-end and persistence-off runs | #80 and #82 scripts |
|---|---|---|
| GUI | Production build, unmodified | Production build, default (legacy) API mode |
| Backend | Production build, unmodified, with a connection guard loaded before it | Mock server |
| Database | PostgreSQL 17, `childbex_81_disposable`, scratch schema | None |
| Authentication | **Actual:** Keycloak 26.4, its own sign-in page, signed tokens, refresh, logout | **Simulated:** synthetic token |
| Browser | Chrome, headless, actual mouse and keyboard input | Chrome, visible window, actual DPR |
| Data | Synthetic images, patient and accounts | Synthetic images |

- The Keycloak server runs in a temporary container with a realm made for this test. It is **not** a copy of the production configuration. The production sign-in server was never contacted: its name leads to the container, and every other outside address is blocked.
- Patient, Series and project membership are inserted by SQL, because no API adds a Series to a project. Projects, archive, restore and maintenance freeze use the real API.
- Database access used only `childbex_81_disposable` as `childbex_81_tester`. No connection was refused and no schema was left behind. No role, privilege or purge was changed or run.

## 4. Acceptance matrix

| Area | Scenarios | Result |
|---|---|---|
| Sign-in, roles, forged tokens | E1 | PASS |
| Persistence: create, move, note, delete, undo, redo, reload | E2 | PASS |
| Second workstation, DPR 2 | E3 | PASS |
| Ownership: another radiologist sees and changes nothing | E4 | PASS |
| Project isolation | E5 | PASS |
| Conflicts: use saved version, keep mine, deleted elsewhere | E6 | PASS |
| Retries: lost request, lost answer, backend down, maintenance | E7 | PASS |
| Temporary drafts on an incomplete load | E8 | PASS |
| Navigation, reload and logout questions with unsaved work | E9 | PASS |
| Archived project | E10 | PASS |
| Image identity: file replaced, stored hash wrong | E11 | PASS |
| Votes and completion beside annotations | E12 | PASS |
| Nothing clinical in browser storage; `/dwv` sends nothing | E13 | PASS |
| Token refresh; ended session | E14 | PASS, except **finding 2** |
| Logout; other account in the same browser | E15 | PASS, except **finding 1** |
| Backend log free of content; no 5xx; history complete | E16 | PASS |
| Sign-in server late | E17 | **FAIL (finding 3)**; reload works |
| Dataset snapshots and labels identical with and without annotations (DESIGN §12) | new test in `dataset-snapshot.integration.spec.ts` | PASS |

**Persistence off** (the default), compared with the #100 build on 361 slices, two loads each:

| | #100 build | Persistence off | Persistence on |
|---|---|---|---|
| Each file requested once, with the session token | yes | yes, the same requests | yes |
| File requests at once, at most | 8 | 8 | 8 |
| Files finished when the first image appears | 4 and 5 | 6 and 8 | 361 and 361 |
| Token refreshed before the queued loading (#83) | yes | yes | yes |
| One failing file: other slices shown, completion blocked | yes | yes | yes |
| Annotation requests in the whole session | 0 | 0 | not applicable |

Annotations stored earlier stay untouched while persistence is off, and are shown again when it is on.

The last row of "persistence on" is the accepted limitation of F25 ([DECISIONS-81](DECISIONS-81.md)): accepted for controlled functional acceptance only. Progressive loading with exact-byte SHA-256 verification is a separate follow-up and a gate before clinical enablement.

## 5. Failed runs and corrections

**End-to-end script.** It is new in this phase. Earlier runs: 32/42, 63/66, 69/72, 69/72. The final run is 73/76. Failures that came from the script:

- a tool was not selected, or a stroke was outside the window;
- at DPR 2 it clicked at device pixels instead of CSS pixels;
- it compared raw points of a dragged shape instead of its position;
- it counted drawings of a page that had been left. This had also **hidden finding 2** in one run;
- one failed scenario left the project archived for the next ones.

The persistence-off script stopped once at its first sign-in, while the computer was busy. The cause of that stop was not recorded; finding 3 is likely.

**#80, headed:**

- The first run gave no input to one scenario, because its window was covered. The script now sets the same Chrome switches as the #82 script.
- The next run stopped after 79 of 106 scenarios: my port range included 10080, which Node blocks.
- The complete run had 4 failed checks in `patient` at DPR 2 and `privatePatient` at DPR 1. Chrome refused real fullscreen ("not granted"). Both scenarios were repeated alone, three times at both DPRs: no failure in 12 runs. I think another window had the focus, but this is **not proven**.

**#82, headed:** the first run had one failure at DPR 1, also "fullscreen: not granted". The complete second run passed.

No existing assertion was changed and no timeout was raised.

## 6. Not tested

- **NOT RUN:** owner's manual acceptance (81.4b), physician wording review of #80.
- **NOT RUN:** production Keycloak configuration, HTTPS and the production proxy, HTTP/2, other browsers, real images, many users at once.
- **NOT RUN:** retention purge (not authorized); multi-frame (out of scope).
- The full GUI and backend suites were not repeated, because product code did not change. Last GUI result: 1695/1695 (81.3b.1).
- The read-only project Viewer was not opened end to end. It has unit tests.

## 7. Changed files

| File | Change |
|---|---|
| `scripts/issue81-e2e-stack.js`, `scripts/issue81-e2e-preload.js` | New: the local environment, for the scripts and for the owner |
| `docs/issue-81/verify-81.4a/` | New: `run.mjs` (matrix), `disabled.mjs` (persistence off), `workstation.mjs` (browser) |
| `docs/issue-81/ACCEPTANCE-81.4.md` | New: the owner's checklist |
| `scripts/issue81-scratch-target.js` | One cast in `assertPinned`, which was never used before and always failed |
| `docs/issue-80/verify/manifest.mjs`, `run.mjs` | `ALL_DPR=1,2` runs every scenario at both DPRs (default unchanged); covered windows are not suspended in headed mode |
| `dataset-snapshot.integration.spec.ts` | New test for DESIGN §12 |

## 8. Run it again

Build as in [ACCEPTANCE-81.4.md](ACCEPTANCE-81.4.md) §1. `disabled.mjs` also needs the #100 build (`e596e3b`, `PROJECT_SCOPED`) in `dist/81.4a/gui-baseline100`.

```
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-e2e/persistence.mjs <outDir>
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-e2e/disabled.mjs <outDir>
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run -- --testPathPatterns=dataset-snapshot.integration
HEADED=1 ALL_DPR=1,2 node docs/issue-80/verify/run.mjs <url> <outDir> 10100
```
