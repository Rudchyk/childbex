> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #81: Phase 81.2c report (independent review corrections F11–F15)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`
**Reviewed commit:** `792160f` (81.2b). **Base:** origin/main `345d101` (#99), merged in `49737d9`. **New commits:** §10.
**Scope:**
- Backend corrections F11–F15 only. The accepted architecture is unchanged.
- No 81.3 work. No PR, merge, deployment, Docker, Codex or GitHub Actions.
- **Database authorization unchanged:** only `childbex_81_disposable`. Nothing touched `childbex_test`, its derived databases or `childbex_98_disposable_schema`.

## 1. Summary

| Area | Result |
|---|---|
| Annotation PostgreSQL integration (real PostgreSQL and HTTP; simulated Keycloak, §7) | **PASS 39/39** (`results/81.2c/annotation-run/`) |
| New regression tests against `792160f` | **11 fail for the intended reasons** (§3); `results/81.2c/baseline-792160f/` |
| Runner F15 against `792160f` | the old runner **exits 0 with a failed test** (reproduced); the new runner fails such a run |
| Runner self-test (negative tests, F15) | **PASS** |
| Full backend suite, through the guarded runner | **PASS**: 50 suites (35 passed, 15 skipped), **518 passed, 0 failed**, 289 skipped (`results/81.2c/full-run/`) |
| Lint, typecheck, build, `git diff --check`, sensitive-data scan | §8 |
| Real authorized purge (needs the cluster role `childbex_annotation_purger`) | **NOT RUN, stopped and reported** (§4). Purge fails closed. |
| Legacy and #98/#99 PostgreSQL suites | **NOT RUN** (skipped, §6). A safe plan for the pre-merge gate is in §6. |

## 2. Corrections

The requirement-to-test mapping is in `TEST-MATRIX-81.md` §2d.

### F11: ledger consistency

The migration now checks history, not just per-row values.

**New insert trigger `project_image_annotations_initial`** (`pia_initial`): a row starts at revision 1, live and unpurged.

**`project_annotation_ledger_consistent`** has a new history check (`piam_consistent`, deferred to commit) that requires:
- `created` at revision 1, live;
- `updated`/`deleted` only after a live step, `restored` only after a tombstone step;
- step ids in revision order;
- `unchanged`/`purged` rows naming the revision and deleted state that were current when they were recorded;
- nothing after a `purged` row.

**New unique index** `piam_purge_once`: one purge per annotation.

All the cases in the GO are refused:
- a contradicting `unchanged`;
- `restored` on a live row;
- creation at revision 2;
- a purge row naming a wrong revision;
- duplicate purge;
- `updated`/`deleted` from a tombstone;
- out-of-order steps;
- a stale `unchanged`;
- a step after a purge.

Valid no-ops (live and tombstone), idempotent replays and append-only history are asserted unchanged in the same test.

### F12: irreversible purge

The setting `childbex.annotation_purge` **no longer authorizes anything**. A purge now needs all of the following:
1. membership of the dedicated role `childbex_annotation_purger` (function `project_annotation_purger()`, false if the role does not exist);
2. a tombstone at least 90 days old (OD-9);
3. a row in the new append-only table `project_image_annotation_purge_authorizations`:
   - `reference` must match a ticket-like pattern, and `approver` must not be blank;
   - `recordedBy` is `current_user`;
   - it can be inserted only by the purge role, for a tombstone, once per annotation;
4. the `purged` ledger row referencing that record (`purgeAuthorizationId`, composite FK; `piam_purge_evidence`). The ledger trigger also refuses a `purged` row without the role (`piam_purge_authorized`).

The refusal (`pia_purge_authorized`) names every missing condition in its DETAIL, for example `missing: purger-role, retention-90-days, authorization-record`.

Tested cases:
- the setting alone is refused, for a recent tombstone and an old one;
- missing evidence;
- forged evidence: it is refused while the role is missing;
- an evidence row written by a non-purger;
- blank reference or approver;
- an append-only record;
- a `purged` ledger row without the role;
- duplicate purge;
- finality after a purge (410; SQL can neither revive nor touch the row).

No purge job was added.

### F13: live writes in the database

The image trigger (`project_annotation_image_version`) now also checks every create and every revision that leaves the row live:
- the image is annotatable: not broken, `numberOfFrames` NULL or 1, SOP UIDs and positive rows/columns present (`pia_image_annotatable`);
- the representation's SOP Instance and Class UIDs equal the image's (`pia_image_identity`);
- every point lies in `[0, columns] × [0, rows]`, and the label position lies within OD-12's bounds `[-columns, 2·columns] × [-rows, 2·rows]` (`pia_geometry_bounds`).

**Tombstone transitions:**
- The update guard refuses a tombstone transition that changes the representation, fingerprint or calibration (`pia_tombstone_content`), so invalid content cannot slip in through a delete.
- A legitimate tombstone after the image file changed still commits (I10 binds live writes only).

Every case is tested with an otherwise correct ledger step, so the representation or the image is the only defect. Boundary values (points on the edge, a label exactly one image size outside) are accepted.

### F14: concurrent replay and freeze

**Reproduced deterministically,** for PUT and DELETE, under both a freeze and the snapshot lock:
1. the original waits on the Series lock;
2. the identical retry (and a same-key request from another reviewer) are paused after their first replay lookup, just before the #99 guard (a `jest.spyOn` that only delays the guard query);
3. the original commits;
4. a freeze is inserted, or the exclusive snapshot lock is taken; the retries are released.

**Fix in `annotation.service.ts`:** when the guard refuses with `REVIEW_FROZEN`/`REVIEW_LOCKED`, `reconcileRefusal` runs, with no write:
1. It first checks (outside any transaction) whether another transaction holds the shared review lock: a guarded write between its freeze check and its commit.
2. It runs the existing `replayBeforeMutation`, with the same role, scope and owner checks, in a fresh snapshot.
3. If the key has committed, it answers the replay (201/200, `replayed: true`).
4. If a guarded write may still commit, it answers **`409 MUTATION_OUTCOME_UNKNOWN`**: the client keeps the key.
5. Otherwise the refusal stands.

**Results:**
- The other reviewer still receives the uniform 404.
- A fresh write stays refused, and the database is unchanged.
- **Original still in flight:** the retry gets `MUTATION_OUTCOME_UNKNOWN`, nothing is written, and the same key then replays the committed outcome.
- The #99 lock order and guard are unchanged, and no write happens during a freeze.

### F15: fail-closed runner (`scripts/issue81-postgres-runner.js`)

**Jest failures always fail the run.** Each of these is a runner failure, even when the guard log is clean:
- nonzero exit or a signal;
- a spawn error or timeout;
- no report;
- `success: false`;
- failed tests or suites;
- runtime-error suites;
- zero suites.

**Cleanup always runs.**
- `withTestRole` disables the test role (NOLOGIN, sessions ended, leftover scratch schemas dropped) in a `finally` once a run may have enabled it. That covers verification failures, pre-launch failures and every Jest failure.
- A cleanup failure is reported together with the test failure.

**One runner at a time.** A session advisory lock in the authorized database (`RUN_LOCK_KEY`) is taken **before** the role is enabled. A second runner stops with exit 3 and changes nothing; this was also shown live during the full run (`results/81.2c/concurrent-runner-refused.txt`). `--check` and `--cleanup` take the same lock.

**Forwarded Jest arguments** are allow-listed: only `--testPathPatterns=` and `--testNamePattern=` with `[A-Za-z0-9._/:-]`. Anything else, including any attempt to replace the setup file, config, environment or runner, stops before the lock.

**Self-test:** these cases are covered with fakes and a recording fake server. No unauthorized database is contacted.

## 3. The regression tests fail against `792160f` for the intended reasons

The 81.2c spec was run with the `792160f` migration and service temporarily restored. The files were restored afterwards (byte-compared). Result: 11 failed, 28 passed (`results/81.2c/baseline-792160f/`).

| Test | Failure against 792160f | Intended reason |
|---|---|---|
| retention | The setting-only purge passed the trigger (it reached commit and failed only on the missing ledger row) | F12: the setting authorized the purge |
| F11 | The `unchanged` step contradicting the live revision **committed** | F11 |
| F12 | The setting-only purge on a tombstone passed the trigger | F12 |
| F13 | A point at x = 256.5 on a 256-wide image **committed** | F13 |
| F14 ×4 (PUT/DELETE × freeze/lock) | The retry got `409 REVIEW_FROZEN`/`REVIEW_LOCKED`, although its key had committed | F14 |
| F14 in flight ×2 | `409 REVIEW_LOCKED` (claimed "not committed") while the original could still commit | F14 |
| lifecycle | The ledger key list lacks `purgeAuthorizationId` | A schema addition (see below), not a behaviour change |

**F15:** with the `792160f` runner and the same old code, `--testNamePattern=F11` gave Jest `1 failed`, `jestExitCode: 1`, and runner **exit code 0** with `problems: []` (`results/81.2c/baseline-792160f-runner/`). By inspection of the old runner:
- `prepare()` (which enables LOGIN) ran outside the `try/finally`;
- concurrent runners had no lock, and one runner's cleanup terminates the other's sessions;
- forwarded arguments were unrestricted.

## 4. Stop-and-report: the purge role is a cluster-level change

Creating `childbex_annotation_purger` (a role) is a **cluster-level change outside the approved test environment**, so per the GO it was not done.

Consequences:
- **Every purge fails closed**, for all roles, including the table owner via the normal path.
- **Not tested:** a successful purge by a real member of the purge role. Finality, duplicate purge and ledger/evidence checks were tested on rows purged by an **owner fixture** (`fixturePurgeSql`, test-only).
- **Owner-bypass limit:** a table owner can disable triggers, so the database cannot stop the owner. Binding protection needs role separation in production: the application must run as a non-owner role that is not in the purge role.

**Required owner decisions:**
- authorize the role and its grants;
- authorize the non-owner runtime role;
- authorize the purge procedure itself (DESIGN §10.3).

## 5. Existing assertions

**Changed: one existing assertion, extended and not weakened.**
- **What changed:** the lifecycle test's exact ledger column list now includes `purgeAuthorizationId`.
- **Why:** F12 adds the column; it holds an id, never content.
- **What still holds:** the test still asserts that the ledger has no representation, geometry or label columns.

**Fixture rework: retention and rollback.** Their purge steps used to rely on the setting and now use the owner fixture. They still assert the same outcomes:
- the purge is final;
- restore gives 410;
- history is kept;
- rollback refuses with a purged row.

The retention test gained one assertion: the setting alone is refused.

**Unchanged:** no timeouts were raised, and no other assertion changed.

**F14 tests:** they now release their locks and transactions on every failure path, with a bounded 10 s wait for held requests. The first baseline attempt hung because a failing test left its lock open. That run was stopped (my own process), and cleanup confirmed the role NOLOGIN and no leftover schema.

## 6. NOT RUN / skipped suites, and a plan for the pre-merge gate

**Skipped in the full run (their opt-in is stripped by the runner):**
- the legacy `TEST_DATABASE_URL` suites: `review`, `migrations`, `dataset-snapshot`, `hierarchy`, `instance-dedup`, `sop-unique`, `cluster-removal`, `backfill/dicom-metadata`, `backfill/review-state`, `backfill/study-series`, `cleanup/duplicate-sop`;
- the #98/#99 suites: `research-project-foundation`, `project-archive-race`, `project-read`, `backfill/research-project`.

The skipped suites, 15 in all, with their skipped test counts from `results/81.2c/full-run/summary.json` (289 skipped tests in total, all in these suites):

| Suite | Skipped |
|---|---|
| `services/review.integration` | 67 |
| `services/hierarchy.integration` | 34 |
| `services/dataset-snapshot/dataset-snapshot.integration` | 25 |
| `db/backfill/dicom-metadata.integration` | 24 |
| `db/backfill/study-series.integration` | 22 |
| `services/project-read.integration` (#99) | 21 |
| `db/migrations.integration` | 18 |
| `db/cleanup/duplicate-sop.integration` | 16 |
| `services/instance-dedup.integration` | 14 |
| `db/sop-unique.integration` | 11 |
| `db/backfill/review-state.integration` | 10 |
| `db/backfill/research-project.integration` (#98) | 9 |
| `db/project-archive-race.integration` (#99) | 9 |
| `db/cluster-removal.integration` | 6 |
| `db/research-project-foundation.integration` (#98) | 3 |

No other suite or test was skipped.

**Why they cannot run as they are:**
- They `CREATE DATABASE` derived databases, `DROP SCHEMA public`, or are hard-wired to `childbex_98_disposable_schema` and the WSL gateway.
- The test role has no CREATEDB, and the guard refuses any other database.

**Safe plan (not executed; it needs a GO, because it changes test code outside #81):**
1. **Target.** Give each suite a single injectable target, read only from the runner's sanitized environment. Remove the defaults to `childbex_test`, `childbex_98_disposable_schema` and the WSL gateway, so that without the runner they skip rather than fall back.
2. **Scratch schemas instead of databases.** Replace `CREATE DATABASE <derived>` and `DROP SCHEMA public` with a per-suite scratch schema `issue81_<16hex>` in `childbex_81_disposable`, as the annotation suite does: search path plus `migrateUp`. Suites that compare whole-database catalogs (`migrations.integration`, the review rollback tests) are filtered to their scratch schema. Where a test truly needs a separate database, it is listed and **not** run without a further owner decision. No new database and no wider role.
3. **Run them** serially through the same runner, with the run lock, the allow-list, the guard (unchanged allow-list: one database, one role, loopback) and per-suite evidence. Diagnose each failure against main with the same method as REPORT-81.2b §9.
4. **Clean up:** role NOLOGIN, no scratch schemas.

## 7. Integration harness: what is real

- **Real:** PostgreSQL 17.4 (`childbex_81_disposable`) and HTTP (a real Express server and the real `setupAPIRoutes`, #99 services and guards, over loopback).
- **Simulated:** Keycloak authentication. A fake `keycloak.protect()` builds the token content (`sub`, realm and client roles) from test headers, so signature, expiry, issuer and the real Keycloak middleware are not exercised.
- **Mocked:** the logger.
- **Spied:** the F14 tests spy on `sequelize.query` only to delay one query; every query still runs.

REPORT-81.2b and TEST-MATRIX §2c have been corrected accordingly.

## 8. Validation

| Check | Result |
|---|---|
| Annotation unit tests: `annotation-representation.spec` (12), `project-annotations.api.spec` (6) | **PASS** 18/18, in the full run |
| Annotation PostgreSQL integration | **PASS** 39/39: the 30 from 81.2b plus F11, F12, F13 and F14 ×6. Guard: 42 connections, all to the authorized target; 0 refused; no leftover schema |
| Baseline against `792160f` | 11 failed, 28 passed, as intended (§3) |
| Full backend suite (guarded runner) | **PASS**: 518 passed, 0 failed, 289 skipped (§6). Guard installed in 50/50 suites, 0 refused; the annotation suite was the only one with database connections; no leftover schema |
| Concurrent runner, live | refused with exit 3, nothing changed |
| Runner self-test | **PASS** |
| Lint (`be`, `libs-schemas`, `libs-constants`) | **PASS**: 0 errors. 18 warnings, none in a #81 file; ESLint on every #81 file directly: clean |
| Typecheck (3 projects) | **PASS** (stale `tsconfig.app.tsbuildinfo` removed first, REPORT-81.2b §10) |
| Build (`be`) | **PASS** |
| `git diff --check` | **PASS** |
| Sensitive-data and scope scan | **PASS**: no credentials, tokens, personal data, DICOM files or local paths (evidence redacted to `<tmp>`/`<repo>`). All test data are synthetic. Changed files: the #81 migration, service, spec, runner, and #81 docs and evidence |
| Cleanup | test role NOLOGIN; no scratch schemas; no test process left running. The Windows PostgreSQL service was not started by me and was left running |

Prettier was not applied to `annotation.service.ts`, which was already not Prettier-formatted at `792160f`. Reformatting it would bury the F14 diff, so the change follows the file's existing style.

## 9. Residual risks

- **R1 (F12).** Purge is unusable until the role is authorized (§4). The owner bypass remains until a non-owner runtime role exists.
- **R2 (F14).** `MUTATION_OUTCOME_UNKNOWN` is conservative:
  - any concurrent guarded clinical write holding the shared lock triggers it, not only this key's original;
  - a request that arrived but has not yet reached its guard is not visible; under the same freeze or lock it is refused by the guard itself;
  - recommendation for 81.3: the client keeps the key for `REVIEW_*` responses too, and retries unchanged.
- **R3.** The legacy and #98/#99 PostgreSQL suites were not run (§6), so they remain a pre-merge gate.
- **R4.** These carry over from 81.2b: pre-existing main failures, load-sensitive 5 s hook timeouts, and REVOKE DELETE/TRUNCATE not applied (no role model yet).
- **R5.** Keycloak authentication is simulated in the integration harness (§7). Real token verification is outside this suite.

## 10. Commits

| Commit | Content |
|---|---|
| [7dd59f3](https://github.com/Rudchyk/childbex/commit/7dd59f3) | fix(db): F11 ledger history, F12 fail-closed purge, F13 live-write checks (migration 202612140000) |
| [bcd4b27](https://github.com/Rudchyk/childbex/commit/bcd4b27) | fix(api): F14 reconciliation of freeze/lock refusals (`annotation.service.ts`) |
| [37082ed](https://github.com/Rudchyk/childbex/commit/37082ed) | test(db): F15 fail-closed runner and its self-tests |
| [d949e0b](https://github.com/Rudchyk/childbex/commit/d949e0b) | test(api): F11–F14 PostgreSQL regressions |
| (HEAD) | docs(dicom): this report, DESIGN/DECISIONS/TEST-MATRIX updates, the REPORT-81.2b harness correction, evidence under `results/81.2c/` |

## 11. Commands (no credentials)

```sh
node scripts/issue81-postgres-runner.js --self-test
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run \
  --evidence tmp/issue-81/81.2c/annotation-run -- --testPathPatterns=annotation.integration
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run --evidence tmp/issue-81/81.2c/full-run
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --cleanup
```

Never run `nx run be:test` directly in a checkout whose `apps/be/.env.local` defines `TEST_DATABASE_URL`.
