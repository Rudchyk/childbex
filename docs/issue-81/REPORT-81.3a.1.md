# Issue #81: Phase 81.3a.1 report (targeted frontend core corrections F16–F19)

**Branch:** `feat/81-dicom-annotation-persistence`. **Reviewed:** `6f0fe8b` (81.3a), findings F16–F19. **Base:** origin/main `345d101` (unchanged). **New commits:** §10.

**Scope:**
- Only F16–F19, inside `apps/gui/src/modules/annotationPersistence/`. The accepted 81.3a architecture is kept: same modules, same responsibilities; all API changes are additive.
- **Untouched:** no Viewer integration, #100, backend, PostgreSQL, migrations, purge, Docker, Codex, GitHub Actions, PR, merge or deployment.

## 1. Summary

| Area | Result |
|---|---|
| New regression tests | `corrections.spec.ts`: 22 tests (F16 5, F17 6, F18 5, F19 6) |
| Against `6f0fe8b` | **20 fail**; the 2 deliberate positive controls pass (§5) |
| After the corrections | Module: 11 suites, **148/148 PASS** |
| Existing safety assertions | All kept. Three existing tests were updated: two to the new contract, one setup to pass the binding (§6) |
| Mutation checks of the new guards | 11/11 caught (§7) |
| Lint, typecheck, build, `git diff --check` | **PASS** (§8.1) |
| Full GUI suite | 58 suites, 1 499 tests. **Not fully green in any run:** 1–29 timing failures per run in existing suites (`AddPatient.flow`, `ReviewSync.rtk`, `Patients.navigation`, `localImport.zip`). They also occur with the module excluded and pass alone. The module's 11 suites passed in every run (§8.2) |

## 2. F16: discard lifecycle across the transport

**Problem.** `dispose()` only stopped the queue from acting on answers. The transport did not know about it. A request waiting in the proactive token refresh, or in 401 recovery, was still fetched after a discard whenever the same user stayed signed in. Hydration's list request likewise.

**Correction.**
- **Liveness passed down.** `SaveTransport.send(attempt, isLive?)` and `ListTransport.list(scope, subject, isLive?)` take a liveness check. The queue passes `() => !disposed`; hydration passes `() => !queue.isDisposed()`.
- **Checked before every actual fetch.** The transport checks `isLive()` before the proactive refresh, and again **immediately before every fetch**, in the same synchronous step as the token read. That covers after the refresh, before 401 recovery, and after recovery before the resend.
- **Result when not live:** `{ kind: 'notSent', code: 'QUEUE_DISCARDED' }`. After a 401 the first answer stands (unknown); nothing is resent.
- **Already dispatched requests are not recalled.** A request handed to `fetch` is not aborted: aborting cannot prove it did not commit.
  - `DiscardedQueue.inFlight` and `UnsavedQueue.inFlight` list those ids. The wording is "may already have reached the server, may still be committed; not cancelled".
  - `SaveQueue.inFlightIds()` supplies them.
  - The F9 rule that the discarded queue's snapshot stays frozen is unchanged.

**Files:** `transport.ts`, `saveQueue.ts`, `queueRegistry.ts`, `hydration.ts`, `apiContract.ts` (the `notSent` code type).

## 3. F17: image binding of unpersistable drafts

**Problem.** A "not saved" geometry kept only its representation. On reopening, it was drawn on whatever image of the new load had the same SOP Instance UID, even if those were different file bytes.

**Correction.**
- **Binding kept with the draft.** `UnpersistableBinding` holds `{ patientImageId, imageSha256, imageFingerprint, sopInstanceUid, sopClassUid }`.
  - `encodeForSave` returns it with every unstorable local geometry whose binding is completely known in the load (`unpersistableBindingIn`). Otherwise it returns `null`.
  - `markUnpersistable(id, code, local, binding)` stores it as `Unpersistable.binding`. It accepts only a well-formed binding, and only together with `local`.
- **Binding verified before redisplay.** `hydrateSeries` checks each "not saved" geometry with `unsavedBindingRefusal` before returning it in `unsaved`. It must have:
  - the same SOP Instance UID;
  - the same image id;
  - the same SOP Class;
  - the same fingerprint;
  - the same SHA-256 of the bytes of the new load.
- **Otherwise kept, and reported as not shown.** The draft stays in memory (status `notSaved`, geometry intact) and is reported in `notShown` with one of these codes: `bindingMissing`, `imageUnknown`, `ambiguousImage`, `imageNotAnnotatable`, `imageVersionUnknown`, `imageIdMismatch`, `imageIdentityMismatch`, `fingerprintMismatch`, `imageVersionMismatch`.
- **The server row stays hidden** behind the newer local state, as in F8.
- **Unchanged:** geometry is never clamped, and unpersistable states are never sent. Same-image F8 behaviour is as before.

**Behaviour change for 81.3b.** The viewer must pass `candidate.binding` to `markUnpersistable`. A draft without a binding is never shown on another load (`bindingMissing`). It is never rebound by SOP UID.

**Files:** `imageIdentity.ts`, `saveQueue.ts`, `hydration.ts`, `index.ts`.

## 4. F18: hydration revision race

**Problem.**
- A list request answered after a newer local write had been acknowledged was drawn as if current: an older revision, or a resurrected deletion.
- At an equal revision, the queue adopted any content.
- A record that `adopt` refused was still reported as restored.

**Correction.**
- **Reconcile first.** `mergeForHydration(items, drafts, acknowledged)` reconciles every listed record that no draft replaces with `queue.acknowledged(id)`:

| Listed revision vs acknowledged | Outcome |
|---|---|
| Newer | planned as before |
| Older | `superseded`. The acknowledged state is drawn instead (planned as `local` against the load); an acknowledged deletion is hidden |
| Equal, identical in every F19 field and in deletion state | planned as before |
| Equal, otherwise | refused `revisionContradiction`; neither drawn nor adopted |

- **No await between reconcile and adopt.** In `hydrateSeries`, everything from reconciliation to adoption runs synchronously after the list request. The queue cannot change between them, except through the viewer's own draw step.
- **Adoption is checked before drawing.** A server record the queue would not adopt (`canAdopt`) is refused as `adoptRefused` and not drawn.
  - This pre-draw check has **no dedicated test**: I found no reachable queue state in which a planned server record fails `canAdopt` without the merge already preferring the local state.
  - It is kept as defence in depth. The post-draw path is tested (N8, §7).
- **Adoption is checked after drawing too.** If the draw step itself changes the queue (a dwv command completes during drawing), a refused adoption is reported in `notAdopted` and **removed from `restored`**.
- **`adopt` refuses the same revision with other content.** It uses the same rule as the reconciliation, through the shared `adoptable` check.

**Files:** `hydration.ts`, `saveQueue.ts`.

## 5. F19: exact payload reconciliation

**Problem.** Payload equality ignored `imageFingerprint` and `calibrationBasis` in three places:
- response validation;
- replay reconciliation;
- the acknowledged state rebuilt from a server view, which dropped `calibrationBasis`.

**Correction.**
- **One equality: `samePayload`.** It compares the image id, SHA-256, fingerprint, normalized `calibrationBasis` (absent = `null`, as the server stores it) and representation (canonical JSON).
- **Used everywhere:**
  - `viewMatchesPayload`, the applied response check;
  - `desiredEquals`, the later current state, which now goes through `viewMatchesPayload`;
  - `isSynced`;
  - `adopt`;
  - hydration reconciliation.
- **Rebuilt acknowledged states keep the calibration basis.** `payloadOfView` includes `calibrationBasis` and is used by `adopt`, `keepMine` and `takeServer`.

**Test fake aligned with the backend.**
- The fake's `unchanged` check now also compares `calibrationBasis`, and an update now stores it, as `annotation.service.ts` does (lines 467–473 and 485).
- Before, a change of only the calibration basis was answered `unchanged`, which the real backend never does.

**Files:** `apiContract.ts`, `saveQueue.ts`, `hydration.ts`, `testing/fakeAnnotationServer.ts`.

## 6. Demonstration: failing before, passing after

**Method.**
1. With the tree clean at `6f0fe8b`, `corrections.spec.ts` was added and run unchanged against the 81.3a code.
2. After the corrections, the **final** test files were run once more against the `6f0fe8b` production sources and test fake. Those 8 files were restored with `git show 6f0fe8b:<path>`, then put back; SHA-256 checksums confirmed them unchanged.

| Block | Against 6f0fe8b | After |
|---|---|---|
| F16 (5) | 5 fail | 5 pass |
| F17 (6) | 6 fail | 6 pass |
| F18 (5) | 5 fail | 5 pass |
| F19 (6) | 4 fail; 2 controls pass ("an absent calibration basis equals the stored null"; "a replay … equals the desired state in every field") | 6 pass |
| Existing suites (126) | 125 pass; the F9 discard-report test fails on the new `inFlight` field | 126 pass |

**Behaviour, not only shape.**
- Two F16 tests stop first on the new `inFlight` field. A temporary copy without that assertion (deleted afterwards) failed on `6f0fe8b` on the behaviour itself:
  - the PUT was fetched after the proactive refresh;
  - it was resent and committed after 401 recovery;
  - the GET was sent.
- The F17 tests failed because the old code redrew the out-of-bounds geometry on changed bytes, and on a load without a SHA-256.

**Fixture corrections made while writing the tests** (test code only):
- `kindOf` returned `'ruler'` instead of the #80 kind `'length'`;
- a "different" fingerprint equalled the fixture's `FP`;
- an assertion that a discarded queue's snapshot becomes empty contradicted the accepted F9 design (the snapshot stays frozen at discard). It now asserts exactly that.

**Changes to existing tests** (none removes or weakens an assertion):

| Test | Change |
|---|---|
| `queueRegistry.spec.ts` › F9 "discard during an in-flight request" | The strict discard report now includes `inFlight: [id]` (stricter) |
| `hydration.spec.ts` › gate F8 "drawn out of bounds, Series closed and reopened" | The setup passes the binding of the image it was drawn on, as `encodeForSave` returns it; every assertion unchanged |
| `hydration.spec.ts` › `mergeForHydration` F8 unit tests | Fixtures carry `binding: null`; the strict expected `unsaved` entry includes `binding: null` |

## 7. Mutation checks of the new guards

Same method as 81.3a §8: one production change, the module tests run, the file restored. The working tree was verified unchanged by checksum.

| Mutation | Caught by |
|---|---|
| N1 no liveness check after the proactive refresh | 2 tests |
| N2 no liveness check after 401 recovery | 1 test |
| N3 the queue does not pass its liveness | 2 tests |
| N4 F17 SHA-256 not compared on redisplay | 1 test |
| N5 F17 a missing binding accepted | 1 test |
| N6 F18 an older listed revision drawn | 2 tests |
| N7 F18 an equal-revision contradiction ignored | 2 tests |
| N8 F18 a not-adopted record still reported restored | 1 test |
| N9 F19 fingerprint left out of `samePayload` | 3 tests |
| N10 F19 calibration basis left out of `samePayload` | 4 tests |
| N11 F19 calibration basis left out of `payloadOfView` | 4 tests |

## 8. Checks

### 8.1 Static checks and build

| Check | Command | Result |
|---|---|---|
| Module tests | `npx jest -c apps/gui/jest.config.ts apps/gui/src/modules/annotationPersistence` | **11 suites, 148/148 PASS** |
| Lint | `npx nx lint gui` | **PASS**: 0 errors, 97 warnings, none in the module (`npx eslint apps/gui/src/modules/annotationPersistence`: clean). Same count as 81.3a |
| Typecheck | `npx nx typecheck gui` (app and spec projects, 3 dependencies) | **PASS** |
| Build | `npx nx build gui` | **PASS** |
| Whitespace | `git diff --check` | **PASS** |

### 8.2 Full GUI suite

Command: `npx jest -c apps/gui/jest.config.ts`. Runs were sequential, alternating with the module excluded (`--testPathIgnorePatterns annotationPersistence`), with nothing else running.

| Run | Module | Failed / total | Failing suites (all outside the module) |
|---|---|---|---|
| B1 | included | 29 / 1 499 | `ReviewSync.rtk`, `AddPatient.flow`, `localImport.zip` |
| A1 | excluded | 1 / 1 351 | `AddPatient.flow` |
| B2 | included | 2 / 1 499 | `AddPatient.flow`, `ReviewSync.rtk` |
| A2 | excluded | 3 / 1 351 | `AddPatient.flow`, `ReviewSync.rtk`, `Patients.navigation` |
| Those 4 suites alone | — | **0 / 156** | — |

- **What the failures are:** 1-second `findBy`/`waitFor` misses (`Unable to find an element`), 5-second test timeouts, and UI states asserted before they settled.
- **The pattern matches the known environment-related timing failures** recorded in REPORT-81.3a §9.2:
  - the same existing suites fail;
  - the count swings widely between runs: here 29 with the module and 1 without, then 2 with and 3 without;
  - in 81.3a the module-excluded runs were the worst (66 and 28);
  - the suites pass when run alone.
- **None of these suites imports the module.** Its 11 suites passed in every run.
- No timeout, test or assertion outside the module was changed.
- The separate issue for these suites' timing sensitivity, recommended in 81.3a, still stands.

## 9. API changes (additive)

| Module | Change |
|---|---|
| `apiContract.ts` | `samePayload`, `normalizedCalibrationBasis`, `payloadOfView`; `SendResult` `notSent` code also `QUEUE_DISCARDED` |
| `transport.ts` | `send(attempt, isLive?)`, `list(scope, subject, isLive?)` |
| `saveQueue.ts` | `markUnpersistable(id, code, local?, binding?)`; `Unpersistable.binding`; `canAdopt`, `acknowledged`, `inFlightIds`; `AcknowledgedState` |
| `queueRegistry.ts` | `DiscardedQueue.inFlight`, `UnsavedQueue.inFlight` |
| `imageIdentity.ts` | `UnpersistableBinding`, `unpersistableBindingIn`; `SaveCandidate` failures carry `binding` |
| `hydration.ts` | `mergeForHydration(items, drafts, acknowledged?)` returns `superseded` and `contradicted`; `UnsavedLocal.binding`; `unsavedBindingRefusal`; `HydrationResult.notShown`, `.superseded`, `.notAdopted`; refusal codes `revisionContradiction`, `adoptRefused`; `ListResult` `notSent` also `QUEUE_DISCARDED` |

## 10. Commits and files

| File | Change |
|---|---|
| `apps/gui/src/modules/annotationPersistence/{apiContract,transport,saveQueue,queueRegistry,imageIdentity,hydration,index}.ts` | F16–F19 corrections |
| `apps/gui/src/modules/annotationPersistence/testing/fakeAnnotationServer.ts` | calibration basis as the backend (test-only) |
| `apps/gui/src/modules/annotationPersistence/corrections.spec.ts` | new: 22 regression tests |
| `apps/gui/src/modules/annotationPersistence/{queueRegistry,hydration}.spec.ts` | updated as in §6 |
| `docs/issue-81/REPORT-81.3a.1.md` | new |
| `docs/issue-81/TEST-MATRIX-81.md` | new §2f (F16–F19); F8 and F9 gate rows note 81.3a.1 |

Commits are listed in the push summary for review.

## 11. Still deferred (NOT RUN)

- **DWV integration (81.3b):**
  - the viewer passes `candidate.binding` to `markUnpersistable`;
  - shows `notShown` and `notAdopted` with their queue status;
  - presents discard reports with `inFlight` as "may still be saved".
- **Browser acceptance:** F7–F9 at Viewer level, owner manual acceptance (81.4).
- **#100 dependency** unchanged.
