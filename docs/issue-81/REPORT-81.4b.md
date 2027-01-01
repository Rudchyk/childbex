> **Historical execution record (OD-S10).** Commands using the retired PostgreSQL E2E stack are not current instructions. See [EVIDENCE-81.md](EVIDENCE-81.md) for restored scripts and deferred scenario ports. F25 remains open.

# Issue #81 Phase 81.4b: session recovery of #114 integrated, automated acceptance repeated

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`. **Code under test:** `d57ec4b`. **Date:** 2026-12-17.

**Scope:** merge of `main`, the connection between the annotation queues and the session recovery of #114, tests and documents. No PR, merge into `main`, deployment, production configuration or work on #116 and #117. The owner's manual acceptance has not started.

## 1. Result

An unsaved annotation now survives the end of a session. Its owner signs in again, finds it, and stores it with **Retry**. All three faults found in 81.4a are gone in the end-to-end runs.

| Check | Result | Evidence |
|---|---|---|
| Recovery end to end, R1–R9 (new) | **64 of 64 PASS** | [recovery.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/recovery.json) |
| The same script on the 81.4a build, R1–R3 | 8 of 12, **4 FAIL as expected** | [recovery-before-81.4b.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/recovery-before-81.4b.json) |
| End-to-end matrix of 81.4a, E1–E17 | **77 of 77 PASS** (81.4a: 73 of 76) | [e2e.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/e2e.json) |
| Persistence off, #83 and #100 loading | 29 of 29 PASS on the repeat; first run 28 of 29 (§5) | [disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/disabled.json) |
| #114 matrix with the real Keycloak | 56 of 56 PASS | [issue-114.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/issue-114.json) |
| #82, headed, DPR 1 and 2 | 104 of 104 PASS | [issue-82-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/issue-82-headed.json) |
| #80, headed, every scenario at DPR 1 and 2 | 8192 of 8192 PASS (106 runs), no fullscreen refusal | [issue-80-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/issue-80-headed.json) |
| Full GUI suite, 3 workers | 1755 of 1755 PASS, 83 suites | run on the content of `d57ec4b` |
| Annotation suites on PostgreSQL | 57 of 57 PASS | [postgres-annotation.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/postgres-annotation.json) |
| Dataset snapshot suite on PostgreSQL | 26 of 26 PASS | console only |
| Full backend suite on PostgreSQL | 805 PASS, **4 FAIL**; none from this phase (§5) | [postgres-full.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/postgres-full.json) |
| Typecheck (GUI, backend), ESLint on the changed files, production builds | PASS | |

## 2. Merge

- Merge commit `b63649e165681e096e63382c0e80133470439643`, parents `ae32850` (this branch) and `bbfacfe` (`main` with PR #115). No rebase, no force push.
- **One conflict:** `HeaderAuth.tsx`. `main`'s phases and its retry of a stalled logout are kept. The logout button first asks the annotation guard of #81, then runs `main`'s logout.
- **Merged automatically and read:** `reauth.ts`, `routes.constants.ts`, `jest.config.ts`. Compared with `main`, the whole `auth` folder differs only by `authorizedGeneration` in `reauth.ts`, a function this branch already had.
- **Also checked:** the DICOM loading of #83 and #100 sends nothing when a token refresh is abandoned.

## 3. What was connected

1. **One registration per tab** (`runtime.ts`). The annotation runtime registers one source with `registerUnsavedWork`. It reports only the owners (`sub`) of unsaved, unknown and in-flight work. It discards all queues only when #114 calls it after a confirmed discard. Replacing the runtime removes the old registration; tests cover this.
2. **Late answers** (`saveQueue.ts`). A save confirmed only after its session ended is not shown as saved and starts nothing. Retry repeats it with the same key and body, and the server recognises it.
3. **Pending logout** (`useGuardedLogout.tsx`). A logout that is still waiting or asking ends with its session.

Points 2 and 3 are **two more faults** that the new tests found in the merged code. Without point 3, an unanswered logout question could log out, or ask, the person who signed in next.

Drafts stay in memory only. The recovery screen never names the work, the project, the Series or the owner.

### The old failure first

The new tests ran on the merge commit before the connection was made: **20 of 22 failed** ([list](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/unit-before-integration.txt)). The two that passed are controls. With the change, all 22 pass.

In the browser, the 81.4a build shows "Redirecting to login…" with a question to leave the page. In R1 the drawing was gone after signing in again ([before](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R1-before-81.4b.png), [ended](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R1-ended.png), [recovered](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R1-recovered.png)). In R2 and R3 it came back only because the server had already stored it.

## 4. Recovery matrix

| # | Scenario | Result |
|---|---|---|
| R1 | Unsaved annotation, same user | PASS |
| R2 | Outcome unknown, same user | PASS |
| R3 | Save in flight, answered after the session ended | PASS |
| R4 | Another account signs in, then the owner returns | PASS |
| R5 | Another account discards after a confirmation; "Keep it" keeps it | PASS |
| R6 | Token refresh stalls, its answer comes late | PASS |
| R7 | Logout: stay, logged out in another tab, discard | PASS |
| R8 | Series and project navigation after recovery | PASS |
| R9 | Read-only project Viewer: no annotation request at all | PASS |
| E14 | Session ended with an unsaved change (81.4a finding 2) | PASS |
| E15 | Logout from a Series page (finding 1) | PASS, 8 of 8 attempts |
| E17 | Sign-in server answers late (finding 3) | PASS |

R1–R3 also check, against the database and the recorded requests: nothing is sent without Retry; Retry sends the same key and the same bytes with the new token; one row, one history entry, the right owner and image. R1–R4 check that the hidden page, browser storage and cookies hold nothing of the work; R6 checks the hidden page.

### Two assertions changed

| Assertion | Before | Now | Why |
|---|---|---|---|
| F20, "a later change waiting…" (`ProjectReviewViewer.corrections.spec.tsx`) | Retry leads to 2 requests in all | Exactly 3: the first, its identical repeat (answered as a replay), then the later change | A confirmation to an ended session is no longer trusted |
| E14 (`scripts/issue81-e2e/persistence.mjs`, formerly `verify-81.4a/run.mjs`) | The browser asks before leaving; after "stay" the drawing is on the page | The page stays and hides the content without a question; after signing in again the drawing is there, and Retry stores it | The page no longer leaves. This assertion failed in 81.4a |

No timeout was raised. The evidence of 81.4a is unchanged.

## 5. Failed runs

| Run | What failed | Finding |
|---|---|---|
| Recovery, first run: 62 of 64 | The script expected one status text for R1 and R2 | Script error. Work that had failed before the session ended keeps its own reason. The check now names the exact text for each case |
| Persistence off, first run: 28 of 29 | D6: "Loading annotations…" for 20 s after signing in | Very probably lack of memory, **not proven**. The computer had about 250 MB of 32 GB free, used by other programs. 53 repeats of this step never hung: the annotations were ready within 2 s of the images. The 81.4a build slowed down in the same way (up to 12 s). One further repeat stopped earlier, because the sign-in page took more than 30 s |
| GUI tests after the merge, before the change: 16 of 407 | 5 s timeouts in three large suites | Busy computer. One of these suites, run twice on the old and the merged code, passed each time. The later full run passed |
| #80 check, first attempt | The checker was started without `ALL_DPR=1,2` | My command. The same recording was checked again |
| Full backend suite: 4 failures | 2 rollback tests in `review`, 1 schema test in `migrations` | Proven on `main` in [REPORT-81.2d](REPORT-81.2d.md) §4 |
| | `review`, race between a deletion and the freeze | Depends on load, described in REPORT-81.2d §4. Passed 3 of 3 times alone |

This phase changes no backend code.

## 6. Limits

- Unsaved work exists only in its tab. Closing or reloading it loses the work.
- Temporary drawings, which are labelled as not saved, do not hold the session open and are not recovered.
- The address bar still contains the project and Series ids while the content is hidden.
- If the sign-in server stalls, the content stays visible for up to 10 s after the token has expired (#114).
- Keycloak ran in a local container with a test realm. It is not a copy of the production configuration.

**NOT RUN:** owner's manual acceptance; production Keycloak, HTTPS and proxy; sleep and resume; other browsers; real images; purge.

## 7. Release gates

These do not block the functional completion of #81. They **do block clinical enablement**:

| Gate | Content | Status |
|---|---|---|
| [#116](https://github.com/Rudchyk/childbex/issues/116) | Production Keycloak redirects; sleep and resume | Open |
| [#117](https://github.com/Rudchyk/childbex/issues/117) | Recovery of unsaved votes and comments | Open |
| #80 | A physician accepts the wording of the measurements | Open |
| F25 | Progressive loading with exact-byte SHA-256 verification | Open |

Annotation purge stays disabled. Saving annotations stays off by default.

**Remaining for #81 itself:** the independent review of this phase, then the owner's manual acceptance ([ACCEPTANCE-81.4](ACCEPTANCE-81.4.md)). No automated check of #81 is failing.

## 8. Run it again

Build as in [ACCEPTANCE-81.4](ACCEPTANCE-81.4.md) §1. The comparisons also need the 81.4a build in `dist/81.4b/gui-before-81.4b` and the #100 build in `dist/81.4b/gui-baseline100`. `gui-legacy` is a GUI build without the two `VITE_` variables.

```
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-e2e/recovery.mjs <outDir> [enabled|before-81.4b] [R1,R2,...]
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-e2e/persistence.mjs <outDir>
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-e2e/disabled.mjs <outDir>
node docs/issue-114/verify/run.mjs dist/81.4b/gui-legacy <outDir> all dist/114/harness
HEADED=1 ALL_DPR=1,2 node docs/issue-80/verify/run.mjs <url> <outDir> 10100
ALL_DPR=1,2 node docs/issue-80/verify/check.mjs <outDir>/results.json <outDir>/report.json
```
