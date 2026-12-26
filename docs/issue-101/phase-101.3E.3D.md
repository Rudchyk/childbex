# #101.3E.3D — Integration and concurrency QA

Branch `feat/101-research-project-import`; approved baseline `4c08213d86b1bc2fed97bd053355147fa1f7307d`. The owner approved OD-D-01–05 for isolated PostgreSQL testing, OD-D-06–10 for the deadlock correction, and OD-D-11–15 for ownership-safe remediation. [E.3D.1](phase-101.3E.3D.1.md) contains the accepted test-environment evidence. Final gate and cleanup results are recorded below.

## Historical defects and ownership audit

The retained [publication contention regression](../../apps/be/src/services/project-import-publication.integration.spec.ts) reproduced SQLSTATE **40P01** before correction: legacy completion locked Image `FOR NO KEY UPDATE`, publication locked Series `FOR UPDATE` then waited for Image, and completion's Series FK requested `FOR KEY SHARE` after Image. The original 8-case result was 7 PASS / 1 FAIL (`KNOWN_ROLLBACK`); failed publication rolled back intent, receipt, membership and Image effects while clinical completion committed. Early Series `FOR KEY SHARE` removed that cycle (9/9 focused cases) but permitted an unlinked Series to move to another Study during completion. The then-current ownership regression failed with `Expected: SERIES_NOT_FOUND; Received: completed`. These historical results are superseded by the final protocol.

The ownership chain is `patients.id` → `studies.patientId` → `series.studyId` → `patients_images.seriesId`. Study and Series foreign keys cascade on parent deletion or key update; Image deletion follows Series deletion. An unlocked join cannot authorize later completion. Series `FOR KEY SHARE` is compatible with a non-key `studyId` update; Series-only `FOR SHARE` permits Study `patientId` and Patient `deletedAt` changes. Patient ID changes can cascade through the chain. Deletion takes a conflicting parent-row lock. Linked Series have permanent `project_series` membership, Patient/Study/Series membership bookkeeping, patient protection, and E.3C physical guards; reparent, trash and physical mutation are rejected. Unlinked hierarchy changes are allowed and completion must serialize or reject stale ownership.

E.3C statement triggers acquire the import advisory key with `pg_try_advisory_xact_lock` before protected physical writes take target row locks, rejecting a competing write with **55P03**. A mixed writer can hold an Image review lock before trying a protected Series write. Row locks alone would allow its Image → Series request to invert completion's Series → Image order. Legacy repair/direct SQL uses the same triggers for protected writes; Patient trash is non-protected and needs the Patient row lock.

## Final correction and actual SQL order

Only [legacy `completeSeriesReview`](../../apps/be/src/services/review.service.ts) opts into [hierarchy locking](../../apps/be/src/services/hierarchy.service.ts), in its existing transaction. SQL order:

1. `SELECT pg_try_advisory_xact_lock_shared(4352002)` and check active `review_freezes`.
2. `SELECT pg_advisory_xact_lock(4352001)` through the existing import-lock helper.
3. Unlocked Series → Study → active Patient join identifies a candidate Study; this does **not** authorize completion.
4. `SELECT id FROM patients WHERE id = :patientId AND "deletedAt" IS NULL FOR SHARE`.
5. `SELECT id FROM studies WHERE id = :studyId AND "patientId" = :patientId FOR SHARE`.
6. `SELECT id FROM series WHERE id = :seriesId AND "studyId" = :studyId FOR SHARE`.
7. `SELECT ... FROM patients_images WHERE "seriesId" = :seriesId ORDER BY id FOR NO KEY UPDATE`, append completion, recompute caches.

Each locking statement uses a current READ COMMITTED snapshot and rechecks its predicate after a wait. An absent row returns the existing `SERIES_NOT_FOUND`; locks remain to transaction end. Separate statements enforce Patient → Study → Series → Image order. At REPEATABLE READ or SERIALIZABLE, a changed locked row produces expected **40001** rather than stale ownership. The import key precedes row locks and prevents the mixed Image-first cycle: the existing E.3C try-lock fails with 55P03, or completion waits for a writer already holding the key. Other hierarchy-helper callers retain the original unlocked query.

Publication remains shared freeze → Project → import key → intent → Patient → Studies → Series → Images. Its Patient `FOR NO KEY UPDATE`, Study `FOR NO KEY UPDATE` and Series `FOR UPDATE` conflict with completion's corresponding `FOR SHARE`; both acquisition orders serialize before Image. No publication SQL, trigger, migration or 40P01 classifier changed. No automatic retry was added. The global key can make legacy completion wait behind an unrelated physical import; this availability cost prevents the mixed-writer inversion and is an E.4 review point.

## Concurrency and mutation evidence

Guarded PostgreSQL 17.4 `childbex_test` tests used owned scratch schemas, independent connections, explicit barriers and `pg_blocking_pids`. The focused [actual-service contention cases](../../apps/be/src/services/project-import-publication.integration.spec.ts) passed **9/9**: legacy vote create/patch/bulk/completion, project vote create/patch/bulk/completion, and publication-first legacy completion. Captured SQL checks import key → Patient `FOR SHARE` → Study `FOR SHARE` → Series `FOR SHARE` → Image `FOR NO KEY UPDATE` → completion insert. Membership, receipt, single Image and clinical evidence remained committed exactly once.

The [ownership regressions](../../apps/be/src/services/review.integration.spec.ts) cover completion-first Series reparent, Study reparent, Patient ID change, trash and deletion; writer-first versions of all five; Image-first mixed writer; concurrent membership creation and linked immutability; and stale REPEATABLE READ and SERIALIZABLE snapshots. Completion-first protected changes and membership fail fast with 55P03; trash/deletion wait on Patient. Writer-first changes commit, then completion returns `SERIES_NOT_FOUND` with no completion row. Completion-first deletion may cascade previously committed review evidence according to existing unlinked-patient deletion semantics. The mixed writer rolls back its Image note and physical Series change while completion commits. Linked reparent/trash reject with 23514. Stale stronger-isolation snapshots reject with 40001. **14/14 focused ownership cases passed.**

Two temporary mutations were restored byte for byte and not committed. Removing both early hierarchy locking and the import key failed the original publication test with `PublicationFailure: KNOWN_ROLLBACK` (1 targeted failure). Removing hierarchy locking alone is equivalent for that deadlock while the key serializes publication. Weakening Patient `FOR SHARE` to `FOR KEY SHARE` failed the completion-before-trash blocking assertion (`Expected: true; Received: false`). Neither mutant failed compilation or setup.

## Regression and isolation results

| Check                                                  | Final result                                                |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| PostgreSQL required-suite inventory and gate self-test | PASS; 18 required suites, none moved to optional            |
| Complete required PostgreSQL gate                      | 18/18 suites, 349/349 passed, zero skipped                  |
| Canonical DB-free backend Jest                         | 39/39 suites, 654 passed, 1 existing platform-specific skip |
| Spec TypeScript and changed-code ESLint                | PASS                                                        |
| Public catalog and scratch cleanup                     | PASS; no owned schemas/connections or unauthorized objects  |

The first combined gate ran concurrently with a focused PostgreSQL test in a separate scratch schema. Both shared the database-wide import advisory key, and the dataset-snapshot suite's synthetic Image insert was rejected: 17/18 suites, 347 passed and 1 failed. That run is not final evidence. The isolated rerun against the final executable source passed **18/18 suites and 349/349 tests**, including dataset snapshots 25/25 and review 81/81. No required integration test was skipped. The gate self-test and 39-suite DB-free run passed. `npx tsc -b` for both app and spec configurations and changed-code ESLint passed. `npm run be:build` remains blocked before compilation by the known Nx project-graph error: missing `apps/be/tsconfig.base.json`. Whole-file Prettier still flags pre-existing formatting in 13 changed legacy files; the new test block and documentation were formatted without reformatting unrelated code. `git diff --check` passed.

Post-gate read-only inspection verified `childbex_test`, PostgreSQL 17.4 at `172.24.128.1:5432`; zero `issue101_*` schemas, zero matching connections, zero public relations, columns, functions, constraints, triggers, sequences or indexes, and no `public.project_imports`. The two pre-existing public enums retain OIDs 17209375 and 17209416, owner `postgres`, and their original labels. No public cleanup was attempted. The operation-owned temporary focused runner was removed; no mutation copy or gate/review temporary workspace remains. This targeted catalog comparison complements the accepted E.3D.1 full-catalog baseline and fail-closed SQL isolation evidence.

The #81 annotation and #85 Blind Review suites are absent from this unmerged branch and remain REQUIRED integration obligations when those branches are integrated. The migration-index conflict belongs to that separately authorized integration. `HTTP 409 PROJECT_IMPORT_NOT_READY` remains unchanged. F placement/recovery, #101.4, #101.5 and #102 were not implemented.

## INV-E-01–16 status

| Invariant                         | Evidence / remaining scope                                                                                  |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| E-01 atomic database effects      | E.3B rollback evidence; original 40P01 rolled publication back without partial receipt, membership or Image |
| E-02 authoritative intent         | C intent and E.3B publication tests; final required gate                                                    |
| E-03 immutable binding and hash   | C intent transitions and publication validation; final required gate                                        |
| E-04 current authority and target | Publication wrong-actor, inactive-Project and target tests; final required gate                             |
| E-05 NEW patient timing           | E.3B NEW publication and rollback tests; final required gate                                                |
| E-06 physical identity            | Accepted D/E.3B/E.3C tests and final required gate                                                          |
| E-07 clinical isolation           | Nine actual-service contention cases preserve clinical evidence                                             |
| E-08 review freeze                | Existing clinical freeze tests; completion still acquires shared freeze first                               |
| E-09 durable receipt and replay   | E.3B concurrent completion and unknown-acknowledgement tests; final required gate                           |
| E-10 lifecycle serialization      | C intent row-lock tests and E.3B post-lock expiry test; final required gate                                 |
| E-11 durable placement            | Deferred to F by accepted contract; synthetic placement only                                                |
| E-12 unknown outcome              | E.3B reconciliation tests and final required gate                                                           |
| E-13 legacy immutability          | E.3C guards; mixed-writer and linked-hierarchy regressions                                                  |
| E-14 deterministic lock order     | Publication both orders, ownership matrix, membership, mixed writer and two mutations                       |
| E-15 external publication gate    | Existing 409 unchanged; final external regression remains an E.4 check                                      |
| E-16 evidence preservation        | Exact-once contention, ownership rejection and rollback checks; physical placement remains F                |

## Recommended E.4 independent audit scope

Review global import-key availability, SQL locks and snapshots under direct writers and stronger isolation, linked/unlinked deletion semantics, required-suite inventory after #81/#85 integration, and migration-index conflict resolution. Independently verify final-source scratch cleanup and public-catalog stability. Retry policy for residual 40P01 remains deferred to F.
