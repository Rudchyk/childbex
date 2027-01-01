> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# F.3.3D.3.1 — Integration foundation

**Stage result: CONDITIONAL PASS.** This is a DB-free integration candidate, not
complete PostgreSQL or release readiness. Issue
[#101](https://github.com/Rudchyk/childbex/issues/101); owner authorization:
[OD-F34–F43](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8256279111).

## Pinned provenance and scope

| Item                    | Value                                      |
| ----------------------- | ------------------------------------------ |
| Worktree                | `/home/sergi/projects/childbex`            |
| Candidate branch        | `integration/101-main-compatibility`       |
| Accepted feature parent | `ce1e06c93cde72c411aca0001471395e9d440448` |
| Approved main parent    | `9ce3aa7af6ee8e674bc9f69d20d79220bfc4d159` |
| Merge base              | `e596e3b548ef9da1c3f7ce3fbe3170bec3026035` |
| Divergence at preflight | 27 feature-only, 8 main-only commits       |
| Merge commit            | `2aa2fccadd5adb3389dd0b640c99d6f13100d09a` |

The SSH-agent preflight fetched and compared the live remote refs to these
exact SHAs. The working tree was clean, and the integration branch did not
exist locally or remotely. The branch started at the feature SHA; a real
`--no-ff --no-commit` merge of the pinned main SHA produced exactly the 12
audited textual conflicts. The original feature ref was not moved.

## Owner decisions governing later stages

- **OD-F34:** Keep an append-only, timestamp-ordered registry. Once #101
  migrations are applied, rollback is forward-only. Use an explicit #81
  historical prefix; do not add down migrations or change the runner.
- **OD-F35:** Use a separate integration branch and a real merge commit with
  both histories. Separate follow-ups; an eventual feature fast-forward needs
  owner approval. No rebase or force-push.
- **OD-F36:** The future unified harness uses an unprivileged role and marker.
  SQL and provisioning need separate authorization.
- **OD-F37:** Use only the existing Windows PostgreSQL 17.4
  `childbex_test`, owned scratch schemas, sequential tests, and the strongest
  existing guards. Retire the #81 runner only after parity; no database
  deletion.
- **OD-F38:** Make all four #98/#99 suites required in the future gate and
  adapt their expectations under OD-E-01.
- **OD-F39:** Use a historical registry prefix for changed-file fixtures and
  full-registry tests for immutability refusal. Disabling triggers needs
  separate owner approval.
- **OD-F40:** Retain cautious `MUTATION_OUTCOME_UNKNOWN`; document its
  publication interaction and add a concurrency regression.
- **OD-F41:** Complete #101 before integrating #85.
- **OD-F42:** PostgreSQL execution needs separate approval after DB-free
  validation.
- **OD-F43:** Complete the private Google Drive evidence archive under
  OD-F33; transfer is pending. This stage creates no archive material.

## Textual conflict resolution

The 11 integration specs retain the accepted #101 `openLegacyScratch`
harness: explicit authorization and target checks, owned schema,
schema-bound worker, verified reset, and close/leak checks. Main's
`scratchTarget`, `ScratchTarget`, `scratchMode`, `target`/`schema`
harness variables, `resetSchemaSql`, optional database creation, and public
schema reset code were removed **only from these 11 files**. Main's unrelated
#81 harness remains untouched for the later unification stage.

| Conflicting file (under `apps/be/src`)                           | Resolution and retained assertions                                                                                                                                                                                    |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db/migrations/index.ts`                                         | Union of both registries in timestamp order; 22 entries. No migration implementation or migrator change.                                                                                                              |
| `db/migrations.integration.spec.ts`                              | Feature scratch reset, schema-bound `Model.sync` SQL and `legacy_dataset_snapshot_attributions` exclusion; existing migration, baseline and rollback assertions retained.                                             |
| `db/backfill/dicom-metadata.integration.spec.ts`                 | Feature scratch setup, verification, reset and cleanup, including the extra reset site; existing metadata assertions retained.                                                                                        |
| `db/backfill/review-state.integration.spec.ts`                   | Feature scratch lifecycle and review-state assertions retained.                                                                                                                                                       |
| `db/backfill/study-series.integration.spec.ts`                   | Feature scratch lifecycle and study/series assertions retained.                                                                                                                                                       |
| `db/cleanup/duplicate-sop.integration.spec.ts`                   | Feature scratch lifecycle and duplicate-SOP assertions retained.                                                                                                                                                      |
| `db/cluster-removal.integration.spec.ts`                         | Feature scratch lifecycle and cluster-removal assertions retained.                                                                                                                                                    |
| `db/sop-unique.integration.spec.ts`                              | Feature scratch lifecycle and SOP uniqueness assertions retained.                                                                                                                                                     |
| `services/dataset-snapshot/dataset-snapshot.integration.spec.ts` | Feature scratch lifecycle plus main's complete #81 test: project annotations leave preview, labels, split, and manifest unchanged. This test is discoverable in the suite but was not executed in this DB-free stage. |
| `services/hierarchy.integration.spec.ts`                         | Feature scratch lifecycle and hierarchy assertions retained.                                                                                                                                                          |
| `services/instance-dedup.integration.spec.ts`                    | Feature scratch lifecycle and dedup assertions retained.                                                                                                                                                              |
| `services/review.integration.spec.ts`                            | Feature scratch lifecycle, all review assertions, and `historicalMigrationTest` with explicit `202611300000-review-vote-revision` target retained.                                                                    |

Ten resolved specs are byte-identical to the feature parent. The dataset
snapshot spec differs from that parent only by the 65-line #81 annotation
exclusion test. No affected spec contains a conflict marker, main harness
leftover, or `DROP SCHEMA public CASCADE` path.

`libs/constants/src/lib/routes.constants.ts` merged without a textual
conflict. Its project route object contains all keys from both parents, with
21 unique keys: #101 upload routes and #81 annotation routes both survive.

## Combined migration registry

The feature registry had 21 entries and main had 20; their union has 22.
The ordered identifiers are:

1. `202609280000-baseline-schema`
2. `202609281200-patient-image-dicom-metadata`
3. `202609291200-study-series`
4. `202609301200-patient-image-instance-indexes`
5. `202609301800-patient-image-sop-unique`
6. `202609302000-review-status-uncertain`
7. `202609302010-review-semantics-schema`
8. `202609302020-review-state-required`
9. `202609302100-review-completion-series-scope`
10. `202610010000-drop-patient-image-clusters`
11. `202610020000-dataset-snapshots`
12. `202610050000-series-review-completions`
13. `202611300000-review-vote-revision`
14. `202612030000-research-project-foundation`
15. `202612040000-project-completion-references`
16. `202612040100-project-snapshot-attribution`
17. `202612110000-project-completion-order`
18. `202612110100-project-patient-protection`
19. `202612130000-project-archive-race-hardening`
20. `202612140000-project-image-annotations` (#81)
21. `202612180000-project-import-intent` (#101)
22. `202612190000-project-linked-physical-immutability` (#101)

The historical #81 prefix ends at entry 20 and excludes both #101
migrations. The focused DB-free unit test locks exact membership, count,
ordering, uniqueness, relative order, and prefix membership. It introduces
no production registry abstraction.

## DB-free validation

| Check                                                                                                                                                                                               | Result                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx jest --config scripts/postgres-integration-jest.config.cjs --testRegex '.*\\.spec\\.ts$' --runInBand --runTestsByPath apps/be/src/db/migrations/index.spec.ts apps/be/src/db/migrator.spec.ts` | **PASS:** 2 suites, 12 tests. Direct config avoids the repository's TypeScript Jest config ESM/`__dirname` loading error. No DB connection.                                   |
| `npx tsc -b apps/be/tsconfig.app.json apps/be/tsconfig.spec.json --pretty false`                                                                                                                    | **PASS.** Covers the resolved backend specs and new test.                                                                                                                     |
| Static search of the 12 resolved files for conflict markers; search of the 11 specs for main harness leftovers and public-schema destruction                                                        | **PASS:** no matches.                                                                                                                                                         |
| Snapshot test presence and feature-parent diff review                                                                                                                                               | **PASS:** complete #81 test retained; 10 other specs exactly equal feature parent.                                                                                            |
| `node --check scripts/postgres-integration-gate.js`                                                                                                                                                 | **PASS.**                                                                                                                                                                     |
| `npx prettier --check` on registry, new unit test and migration integration spec                                                                                                                    | **PASS.** Whole-file check on all 12 resolved files flags 10 legacy specs; each already fails the same check on the feature parent. No broad formatting churn was introduced. |
| `git -c core.whitespace=cr-at-eol diff --cached --check` before merge commit                                                                                                                        | **PASS.** Plain `git diff --cached --check` flags inherited main CRLF lines as trailing whitespace; `cr-at-eol` accounts for those existing line endings.                     |
| `node scripts/postgres-integration-gate.js --self-test`                                                                                                                                             | **EXPECTED FAIL:** `apps/be/src/services/annotations/annotation.integration.spec.ts` is not yet in the #101 gate inventory. The gate was not weakened or marked passing.      |

No PostgreSQL integration suite, migration, benchmark, Docker command, or
database connection ran. The #81 snapshot test's execution and semantic
compatibility await later stages.

## Production tree and inherited changes

Every production source blob in the merged index matched one parent exactly
except the two files modified on both branches: the manual migration registry
resolution and the automatic routes constants merge. The #81 migration
implementation matched main; both #101 migration implementations and
`migrator.ts` matched the feature parent. Dependency manifests and lockfile
matched both parents. No trigger, authorization, annotation service,
publication service, Phase F contract, or dependency change was made as part
of conflict resolution. Main's existing #81 and #114 code, tests, evidence
and documentation entered through the approved merge history.

## Deferred findings and next boundaries

- **H-1:** #101 immutability triggers can reject later physical Image changes
  linked to Projects with SQLSTATE 23514. Affected fixtures include #81
  annotation integration, project-read, project-archive-race,
  research-project-foundation, and #81 E2E `replaceImage`.
  F.3.3D.3.3 must adapt historical fixtures with the explicit #81 registry
  prefix where appropriate and add full-registry refusal tests. No trigger
  disabling is authorized.
- **H-2:** Main and feature PostgreSQL harnesses differ. F.3.3D.3.2 must
  preserve the existing `childbex_test` on PostgreSQL exactly 17.4,
  explicit Windows/WSL authorization, unprivileged role and marker,
  pre-connection network guard, schema OID/owner and per-connection
  search-path checks, ordered RESTRICT cleanup, external dependency checks,
  session ownership/leak detection, run lock, sequential execution and
  complete mandatory suite inventory. Provisioning needs separate approval.
- **M-1:** #81 rollback tests assume #81 is last. Later work must supply an
  explicit historical registry prefix.
- **M-3:** Four #98/#99 optional suites must become mandatory in the future
  unified gate. The currently missing #81 annotation suite also needs
  registration; #85 integration awaits its separate stage.
- **L-1:** Keep cautious `MUTATION_OUTCOME_UNKNOWN`; document its publication
  interaction and add a concurrency regression later.
- **L-2:** Distinguish temporary freeze-lock contention from actual
  `REVIEW_FROZEN` before #101.5.
- **L-3:** Bind GUI upload token recovery to the original actor in #101.5.
- **L-4:** Document the existing migration commit/ledger interruption gap in
  the runbook.

F.3.3D.3.2 is a separate harness task; F.3.3D.3.3 handles semantic fixtures.
PostgreSQL execution requires separate authorization. #85 integration and
its clinical regressions follow #101. Screen, Tail, F.3.4 and F-I remain
NO-GO. This branch is a reviewable integration foundation only; no PR,
fast-forward, merge to main, production change, or release is authorized.
