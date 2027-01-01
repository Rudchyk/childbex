> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #81: Phase 81.2b report (backend hardening and PostgreSQL validation)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`
**main base:** `345d101` (origin/main, #99), merged by merge commit `49737d9` on top of `47180de` (81.1.2)
**HEAD:** see the commit list in §11. This phase adds commits on top of `49737d9`.
**Scope:** backend only. This phase includes no 81.3 work and no changes to #80, #82 or #83. It has no PR, merge or deployment.

> **Process incident (81.2a), recorded here as instructed.** In 81.2a, a full `nx run be:test` loaded `apps/be/.env.local` (`TEST_DATABASE_URL=…/childbex_test`) and ran the legacy integration suites without authorization. They used `childbex_test` (`migrations.integration` drops and recreates its `public` schema) **and** created or used the derived databases `childbex_test_review`, `childbex_test_backfill`, `childbex_test_review_backfill`, `childbex_test_hierarchy`, `childbex_test_cleanup`, `childbex_test_cluster_removal`, `childbex_test_unique`, `childbex_test_datasets`, `childbex_test_navigation` and `childbex_test_dedup`.
>
> REPORT-81.2a named only `childbex_test`; this corrects it. As instructed, none of these databases was accessed, repaired or reset in 81.2b. The controls in §3 exist so that this cannot happen again.

> **Correction (81.2c).** "Real DB, no mocks" below means that PostgreSQL and HTTP (a real Express server, the real API routes, #99 services and guards) are real. **Keycloak authentication in the integration harness is simulated:** a fake `keycloak.protect()` builds the token content from test headers. Token verification and the real Keycloak middleware are not exercised. The logger is mocked. See REPORT-81.2c §7.

---

## 1. Summary

| Area | Result |
|---|---|
| Annotation PostgreSQL integration matrix (real DB, no mocks) | **30/30 PASS** (`results/81.2b/annotation-run/`) |
| Full backend suite, only through the guarded runner | **PASS**: 509 passed, 0 failed (§10; `results/81.2b/full-run/`) |
| Guard self-test (negative tests) | **PASS** |
| Conditional rollback | **PASS** (empty, refusal ×3, concurrency, reapply, #99 schema kept) |
| The 17 failures of 81.2a | all diagnosed (§9); one #81 regression, fixed; none unexplained |
| Legacy `TEST_DATABASE_URL` suites and #98/#99 disposable suites | **NOT RUN** against PostgreSQL (§8) |
| Lint, typecheck, build, `git diff --check`, scope and sensitive-data scan | §10 |

## 2. Architecture adjustments (owner decisions, 2026-12-13)

These are recorded with history in `DECISIONS-81.md` ("Owner adjustments after the #99 merge"). The superseded rows are kept and marked. `DESIGN-81.md` has an "As implemented" section, inline notes and the §6 route note. `TEST-MATRIX-81.md` has a new §2c.

| Topic | Decision | Where it is enforced / tested |
|---|---|---|
| OD-4 archive | An archived project gives a uniform 404 on read and write. The data and history are kept and become accessible again after restore. There is no bypass. A committed request is not replayed while the project is archived. | `withProjectRead`/`withProjectMutation` (#99); tests "archived project" ×2 |
| OD-5/OD-6 freeze and lock | The #99 guard is reused. `REVIEW_FROZEN` and `REVIEW_LOCKED` are retryable (not committed). Committed idempotent requests are replayed **after** the current authorization and scope checks, without a new write. There is no separate snapshot lock and no bypass. | tests "maintenance freeze", "snapshot capture lock" |
| OD-7 | Unchanged | — |
| Routes | PUT/DELETE include `studyId`; GET does not | `routes.constants.ts`; test "wrong hierarchy" |
| Tables | `project_image_annotations`, `project_image_annotation_mutations` | migration `202612140000` |
| SHA-256 | Returned only in authorized annotation responses (never in project reads or aggregates) | test "peer and aggregate isolation" |
| No stored hash | Images without `fileSha256` are refused (`IMAGE_NOT_ANNOTATABLE`) | test "no authoritative stored hash" |

## 3. Database safety controls

**Authorized target:** `childbex_81_disposable` on the local Windows PostgreSQL 17.4 at `127.0.0.1:5432`, synthetic data only.

1. **Creation without overwrite.** `node scripts/issue81-postgres-runner.js --create` connects as an admin to the `postgres` maintenance database on 127.0.0.1. If the database **or** the role already exists, it stops and changes nothing; a second `--create` was refused this way (verified).
   - It then creates the role `childbex_81_tester` (NOLOGIN; no superuser, createdb, createrole or bypassrls; no memberships).
   - It creates the database with that role as owner and a comment marker, and runs `REVOKE ALL … FROM PUBLIC`.
2. **Restricted role, enabled only during a run.**
   - **Login.** Each run gives the role LOGIN with a random password, valid for 6 hours. Only the SCRAM-SHA-256 verifier is sent, so the plaintext never reaches the server logs.
   - **Afterwards.** A `finally` block resets the role to NOLOGIN with PASSWORD NULL, terminates its sessions and drops leftover `issue81_<16 hex>` scratch schemas. All runs ended with `leftoverScratchSchemas: []`.
3. **Fail-closed checks before any SQL.**
   - **Opt-in and target.** The runner requires `CHILDBEX_81_DISPOSABLE=1` and an exact target: database, host 127.0.0.1, port 5432, user, and no startup options.
   - **Connected server.** Before anything else, it verifies what it is actually connected to: `current_database()`, server address and port, `current_user`, non-superuser attributes, owner, marker and major version 17. The test spec repeats these checks before it creates its scratch schema.
4. **No redirection by the environment.**
   - **Stripped variables.** The test process is started with `NX_LOAD_DOT_ENV_FILES=false`, so `.env.local` is not loaded. Before the start, the runner removes `TEST_DATABASE_URL`, `DATABASE_URL`, `DB_*` and every `PG*` variable. It also removes every other `CHILDBEX_*` variable, which covers the other suites' opt-ins and the runner's own admin credentials.
   - **Set variables.** It then sets only the authorized `DB_*` values.
   - **Self-test.** It proves this with a hostile environment.
5. **Connection guard in every test file.** `--setupFilesAfterEnv=scripts/issue81-jest-db-guard.js` patches `pg.Client#connect` and `net.Socket#connect` before any test code runs:
   - a PostgreSQL connection to any other database, host, port or user is refused before a byte is sent;
   - TCP to port 5432 is allowed only to 127.0.0.1, and no connection to a non-local host is allowed.

   Every decision is logged as a JSON line, with no credentials. The runner fails if any test file lacks an `installed` record, or if any connection was refused or unexpected.
   - **Fixed in 81.2b.** The first runs passed `--setupFile`, which the inferred Nx Jest target silently ignored: "decisions: 0". The runner now passes `--setupFilesAfterEnv` with an absolute path and checks the install record for each suite.
6. **Negative tests.** `node scripts/issue81-postgres-runner.js --self-test` covers:
   - refusals of a real `pg.Client` with no network activity: wrong database (including `childbex_test` and `childbex_98_disposable_schema`), host, port, user and startup options;
   - `net.connect` refusals;
   - the guard log (12 refusals, no password);
   - `prepare`/`create` without opt-in or credentials;
   - a hostile inherited environment;
   - a server that reports a wrong database or no marker;
   - `--create` never overwriting;
   - the RFC 7677 SCRAM test vector.

   Result: **PASS**. Run without opt-in, `--check` and `--run` refuse.

**Evidence of restriction:**
- **Full run.** The guard was installed in all 50 suites. Every PostgreSQL connection came from the annotation suite and went to `childbex_81_tester@127.0.0.1:5432/childbex_81_disposable`; none was refused.
- **Other database suites.** All other database-enabled suites were skipped, because their opt-ins are stripped (§8).

## 4. Requirement → test mapping

See `TEST-MATRIX-81.md` §2c. All tests are in `apps/be/src/services/annotations/annotation.integration.spec.ts`.

Each negative check takes a full snapshot of annotations, ledger, images, projects, freezes and patients before and after the request, and requires them to be equal. Validation cases are labelled, so a failure names its case.

## 5. Invariants, F1–F6 and F10

- **I1–I10 under direct SQL: PASS.** Each refusal asserts its constraint name and leaves the database unchanged. The cases cover:
  - identity fields (project, Series, image, owner, SHA, createdAt, id, schemaVersion, kind/F10);
  - revision skip and decrease;
  - a representation change without a revision increment;
  - missing or modified ledger rows;
  - ledger owner and scope;
  - one row per revision;
  - an append-only ledger;
  - row delete;
  - restore after purge;
  - unauthorized purge;
  - invalid JSON representations, including JSON null, SQL NULL and more than 8192 bytes.
- **I10 is now enforced in the database.** A BEFORE INSERT/UPDATE trigger requires the image row to have the same Series and `fileSha256 = imageSha256` when a live revision is written. It locks the image row FOR SHARE.
- **F1 (SHA-256):**
  - a mismatch is refused;
  - after an image file is replaced, edit and restore are refused, but delete is allowed;
  - the list flags the annotation.
- **F2 (replay):** the applied outcome is replayed together with the current representation. The applied revision is kept separate from the current one. A different body under the same key gives `422 MUTATION_ID_REUSED`.
- **F3/F4:** these are client-side, covered by the 81.1 reference models; the server supports them with per-record revisions and restore of the same id.
- **F5:** invariants, ledger and purge, covered as above.
- **F6:** a uniform, byte-identical 404 for other users, other projects, the wrong hierarchy and archived projects. Authorization and scope are checked **before** a replay.
- **F10:** the kind cannot be changed through the API (refused, no write) or by SQL (trigger).
- **Atomicity:** the annotation row and its ledger row are written in one transaction. A deferred consistency trigger rejects a commit that has one without the other (shown by the logged "Annotation revision and mutation ledger are inconsistent" commit failure in the I-tests).
- **No purge job exists.** Tombstones are kept. Purge is only a deliberate, authorized SQL procedure and is final (`410`).
- **F7–F9** belong to 81.3 and are not claimed.

## 6. Concurrency and replay

All of these ran against real PostgreSQL at READ COMMITTED, the #99 default. Writes are serialized per Series by the #99 `withProjectMutation` lock (Series FOR UPDATE), then the annotation row FOR UPDATE, then the image FOR SHARE.

| Scenario | Result |
|---|---|
| 3 identical retries with one key | one write; the other two are replays (all 201); one ledger row |
| 2 different bodies with one key | 201 + `422 MUTATION_ID_REUSED`; one ledger row |
| 3 concurrent edits at revision 1 | one 200 + two `409 REVISION_CONFLICT`, each with the current revision |
| Edit vs delete; restore vs restore; delete vs delete | exactly one winner each; the revision history stays linear, one step per revision |
| Concurrent creates of one id with different keys | 201 + 409 `REVISION_CONFLICT` |
| The same id created in two projects | 201 + the uniform 404 |
| Stale revision, ABA (the content matches again) | the old revision never applies |
| Freeze active | new writes `409 REVIEW_FROZEN`, nothing written; committed requests replay without a write |
| Snapshot capture lock held | new writes `409 REVIEW_LOCKED`, nothing written; replays still answer |
| Archived, then restored | while archived: the uniform 404, no replay; after restore: the replay answers |

## 7. Rollback of migration `202612140000`

The `down` migration runs in one transaction:
1. `SET LOCAL lock_timeout = '5s'`;
2. `LOCK` both tables in ACCESS EXCLUSIVE mode;
3. if **either** table has any row (live, tombstone or purged, or any ledger row), throw `AnnotationRollbackRefusedError` and roll back;
4. otherwise drop exactly its own two tables and nine functions by name, with no CASCADE.

| Test | Result |
|---|---|
| Empty rollback: the catalog equals the #99 schema exactly; the registry no longer lists the migration; it re-applies and the triggers work again | PASS |
| Refusal with a live row, a tombstone, or a purged row and its history: schema, registry and data unchanged | PASS |
| A writer commits first → the rollback waits, then refuses; nothing changed | PASS |
| A writer holds its lock → the rollback times out (SQLSTATE `55P03`); nothing changed; it succeeds afterwards | PASS |

## 8. NOT RUN, and why

- **Legacy `TEST_DATABASE_URL` integration suites** (`review`, `migrations`, `dataset-snapshot`, `hierarchy`, `instance-dedup`, `sop-unique`, `cluster-removal`, `backfill/*`, `cleanup/*`): not run against PostgreSQL.
  - They create derived databases (`<name>_review`, …), and `migrations.integration` requires a database name that contains "test".
  - Running them would need databases outside the authorization, so the runner strips their opt-in and they skip.
- **#98/#99 disposable suites** (`research-project-foundation`, `project-archive-race`, `project-read`, `backfill/research-project`): not run. They are hard-wired to `childbex_98_disposable_schema`, which must not be reused, and to the WSL gateway.
- **Mitigation.** The #99 behaviour that #81 relies on is exercised in the annotation suite against real PostgreSQL:
  - the freeze guard and its lock;
  - the archive and restore routes;
  - the scope resolver;
  - patient protection;
  - LEGACY isolation.

  The two 81.2a failures that involve these suites were reproduced directly (§9).

## 9. Diagnosis of the 17 failures of 81.2a (4 suites)

| # | Suite / tests | Class | Evidence | Action |
|---|---|---|---|---|
| 1 | `migrations.integration` "legacy model schema unchanged" (1) | **Pre-existing on main** | Its diff contains only #99's `legacy_dataset_snapshot_attributions` (migration `202612040100`, on main). The test "diagnosis: legacy model schema assertion" shows that the compared (filtered) schema is **identical with and without #81**. | None in #81. To be fixed in a #99 follow-up (the test's exclusion list). |
| 2–3 | `review.integration` rollback tests (2) | **#81 regression, fixed. The remaining failure is pre-existing on main.** | In 81.2a these tests first hit #81's missing `down`. The test "diagnosis: review rollback" shows that on the **main** migration set, `migrateDown` already fails on the irreversible #99 migration `202612130000`. With the conditional `down`, the branch now reverts `202612140000` and then fails exactly as main does. | Conditional `down` added (§7). The #99 part is not changed here (no unrelated #99 refactoring). |
| 4–17 | `upload-sessions.api.spec` and `patients.api.spec` (14), hook timeout at 5000 ms | **Environment** (load-sensitive timeout) | These mock-based specs open no database connection: the guard recorded none. They `require('../api')` inside a `beforeAll` with Jest's default 5000 ms. That import takes about 2.5–3.0 s on this machine **with or without** the #81 route import (measured 2728/2572 ms with #81 and 3032/2535 ms without, using a temporary uncommitted timing spec). In 81.2a the suite ran in parallel with the database suites. In 81.2b they pass alone (14/14) and in the serialized full run. | No change. Assertions and timeouts are unchanged. Risk noted in §12. |

## 10. Final validation

| Check | Result |
|---|---|
| Annotation unit tests (`annotation-representation.spec` 12, `project-annotations.api.spec` 6) | **PASS** 18/18 (in the full run) |
| Annotation PostgreSQL integration (real DB) | **PASS** 30/30 |
| Migration and rollback regressions (real DB) | **PASS** (§7) |
| Relevant #98/#99 regressions | Unit and API suites: **PASS** in the full run. PostgreSQL suites: **NOT RUN** (§8) |
| Full backend suite (guarded runner only) | **PASS**: 50 suites, 509 passed, **0 failed**, 289 skipped (the 15 PostgreSQL suites in §8). The guard was installed in 50/50 suites; 0 connections were refused; the only database suite was the annotation suite (30 connections, all to the authorized target); no scratch schemas were left (`results/81.2b/full-run/`). `upload-sessions.api.spec` and `patients.api.spec` also pass on their own, 14/14 (`results/81.2b/timeouts-run/`). |
| Guard self-test | **PASS** |
| Lint (`be`, `libs-schemas`, `libs-constants`) | **PASS**: 0 errors. The 19 warnings are all in files #81 does not touch (two `no-explicit-any` in the new spec are annotated). ESLint on all #81 files, including `scripts/issue81-*.js`: clean. |
| Typecheck | **PASS** (`be`, `libs-schemas`, `libs-constants`). Note: running `be:build` first makes `be:typecheck` fail with TS6305, because the build (`clean: true`) rewrites `dist/apps/be`, typecheck's `outDir`. This is a repository configuration issue, independent of #81. Removing the generated `dist/apps/be/tsconfig.app.tsbuildinfo` restores it. |
| Build (`be`) | **PASS** |
| `git diff --check` and trailing whitespace on new files | **PASS** |
| Sensitive-data and scope scan | **PASS**: no credentials, tokens, personal data or DICOM files. The only connection URLs are the self-test placeholders (`u:p`, `x`). Evidence logs have local paths redacted (`<tmp>`, `<repo>`). Changed files are #81 backend, docs and test scripts only. The only #99 change is the `export` of `withProjectMutation`. |

## 11. Commits

| Commit | Content |
|---|---|
| [49737d9](https://github.com/Rudchyk/childbex/commit/49737d9) | Merge of origin/main `345d101` (#99), from 81.2a, published now |
| [ff5d949](https://github.com/Rudchyk/childbex/commit/ff5d949) | test(db): fail-closed runner for the #81 disposable PostgreSQL target |
| [239c74b](https://github.com/Rudchyk/childbex/commit/239c74b) | feat(api): project-scoped DICOM annotation persistence backend |
| [49b851e](https://github.com/Rudchyk/childbex/commit/49b851e) | test(api): real PostgreSQL matrix for #81 annotations |
| (HEAD) | docs(dicom): this report, DECISIONS/DESIGN/TEST-MATRIX updates, REPORT-81.2a, evidence under `results/81.2b/` |

## 12. Reproducible commands (no credentials)

Admin credentials for `--create` and for enabling the role are read from `CHILDBEX_81_ADMIN_USER` / `CHILDBEX_81_ADMIN_PASSWORD`. If those are unset, `DB_USER` / `DB_PASS` are parsed from `apps/be/.env.local`; they are never printed and never passed to tests.

```sh
node scripts/issue81-postgres-runner.js --self-test
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --create   # once; refuses if it exists
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --check
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run \
  --evidence tmp/issue-81/81.2b/annotation-run -- --testPathPatterns=annotation.integration
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run --evidence tmp/issue-81/81.2b/full-run
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --cleanup  # role NOLOGIN, drop leftovers
```

**Do not run `nx run be:test` directly** in a checkout whose `apps/be/.env.local` defines `TEST_DATABASE_URL`.

## 13. Limitations and risks

- **R1.** The legacy and #98/#99 PostgreSQL suites were not run (§8). A CI or owner-authorized run of those suites is still needed before merge.
- **R2.** The pre-existing main failures (§9, rows 1–3) remain until #99 follow-ups fix them. The `review.integration` rollback tests will keep failing on main and on this branch.
- **R3.** The `upload-sessions` and `patients` specs spend about half of the default 5 s hook budget on the API import. Under heavy parallel load they can time out regardless of #81.
- **R4.** `REVOKE DELETE/TRUNCATE` on the annotation tables from the application role is not applied (the role model is not established). Protection relies on triggers and is tested; `TRUNCATE` is not covered by row triggers.
- **R5.** F7–F9 (client) belong to 81.3. The client must treat `REVIEW_FROZEN` and `REVIEW_LOCKED` as not committed (`NOT_COMMITTED_CODES`).
- **R6.** The database `childbex_81_disposable` and the role `childbex_81_tester` persist for later runs. The role is NOLOGIN between runs, and the database holds no scratch schemas.
- **R7.** The 81.2a incident: the state of `childbex_test` and its derived databases is unknown and was left untouched, as instructed.
- **R8.** The #80 physician wording acceptance remains a clinical release gate. No clinical release is authorized.
