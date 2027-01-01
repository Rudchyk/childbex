> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Issue #81: Phase 81.2d report (PostgreSQL regression completion)

> **Archive note (2026-12-18).** The generated evidence (`results/`), the Phase 81.1 spike (`spike/`) and the one-time `verify-81.3b/` smoke script are no longer in the working tree. They are preserved unchanged at the Git tag [`issue-81-evidence`](https://github.com/Rudchyk/childbex/tree/issue-81-evidence/docs/issue-81) (commit `d199ec6`); paths such as `results/…` and `spike/…` below refer to that tag. The index, with the SHA-256 of every archived file, is [EVIDENCE-81.md](EVIDENCE-81.md). The reusable end-to-end scripts formerly in `verify-81.3b.1/`, `verify-81.4a/` and `verify-81.4b/` are now in [`scripts/issue81-e2e/`](../../scripts/issue81-e2e/).

**Branch:** `feat/81-dicom-annotation-persistence`. **Reviewed and accepted:** `233c85e` (81.2c, F11–F15). **Base:** origin/main `345d101` (unchanged). **New commits:** §9.

**Scope:**
- Test infrastructure only: the 15 PostgreSQL suites that 81.2b/81.2c skipped now run.
- **Database authorization unchanged:** only `childbex_81_disposable`, as the restricted role `childbex_81_tester`.
- **Untouched:** `childbex_test`, its derived databases and `childbex_98_disposable_schema`. No new database, role, grant, Docker, Codex or GitHub Actions.
- No production code change. Physical purge stays disabled. No 81.3 work, PR, merge or deployment.

## 1. Summary

| Area | Result |
|---|---|
| The 15 formerly skipped legacy and #98/#99 PostgreSQL suites | **All run**: 289 tests, **286 pass, 3 fail** |
| The same 15 suites on unchanged main, same isolation | **286 pass, 3 fail: the same 3 tests** (§4) |
| #81 regressions | **None** |
| Complete guarded backend suite | 50 suites, 807 tests: **804 pass, 3 fail (pre-existing), 0 skipped**. The runner reports FAIL, as it must (§5) |
| Annotation PostgreSQL regression | **PASS 39/39** |
| Runner self-test (now including the scratch target) | **PASS** |
| Lint, typecheck, build, `git diff --check` | **PASS** (§6) |
| Tests that need database-level isolation | **None found** (§3) |

## 2. How the suites run safely

**New:** `scripts/issue81-scratch-target.js`, plain CommonJS next to the guard, with types in `.d.ts`; the suites `require` it. It is active only when `CHILDBEX_81_DISPOSABLE=1` and `CHILDBEX_81_RUNNER=verified`, which only the runner sets.

**Checks before any SQL.** Under the runner it refuses unless all of the following hold, and none of these checks opens a connection:
- `DB_*` is exactly the authorized database, host, port and test role;
- `DB_PASS` is set;
- `TEST_DATABASE_URL`, `DATABASE_URL`, `CHILDBEX_98_DISPOSABLE` and `CHILDBEX_99_DISPOSABLE` are unset.

**Checks on the server.** It then checks the server's own identity with the same checks as the runner and the annotation suite: database, loopback address, port, role, no superuser or createdb/createrole/bypassrls, no role memberships, owner, marker, PostgreSQL 17.

**Scratch schemas.**
- **Names:** every schema is `issue81_<16 hex>`. The runner already drops leftovers with that name and fails the run if one was left.
- **Search path:** a connection is pinned by `SET search_path` in an `afterConnect` hook. This uses no startup options, which the guard refuses. Unlike Sequelize's `prependSearchPath`, it works with the suites' `bind` parameters.
- **Isolation:** the search path holds only the scratch schema, so nothing outside it can be read or written by name.
- **Default schema:** Sequelize's default schema (`describeTable` for `sync({ alter })`) is also set to the scratch schema.
- **Reset and drop:** these accept only `issue81_<16 hex>` names. `public` or another suite's schema can never be reset or dropped.

**Changes per suite, mechanical.** These hold for all 15 suites:
- The suite is enabled by its original opt-in **or** by the runner.
- In runner mode, `beforeAll` gets a scratch schema instead of creating a derived database or connecting to `childbex_98_disposable_schema`. Without the runner the original code is unchanged; it is only re-indented into the `else` branch, and the `DB_*` assignments moved up within it before any module reads them.
- The legacy `DROP SCHEMA public CASCADE; CREATE SCHEMA public;` becomes the scratch-schema reset in runner mode.
- The #98/#99 suites' own scratch-name checks also accept `issue81_<16 hex>` in runner mode.
- Teardown drops only the scratch schemas, then closes the connections.
- **No assertion, test, `it`/`describe`, timeout or skip changed**, which a review of the diff confirms. The only changed lines are the enabling conditions, the setup branches and the cleanup name checks.

**One environment correction.** `project-read` (#99) builds its fake token under `process.env.KEYCLOAK_CLIENT`, which its original path loads from `apps/be/.env.local`. The runner never loads that file, so the suite failed 4 tests with 403. In runner mode it now sets the same value, `dashboard`. The technical-admin check reads `resource_access.dashboard`, so the tests depend on that value. After the change: 21/21.

**CI coverage.** CI runs `nx run-many -t test` without any database variables. These suites skipped there before and still skip, so CI coverage is unchanged.

**Runner self-test additions:**
- the environment refusals (no runner, `childbex_test`, the #98 database, a remote host, an admin user, no password, `TEST_DATABASE_URL`, the #98/#99 opt-ins), each also refused by `createTarget` before connecting;
- names that are not scratch schemas, including `public`, `issue99_…`, upper case and an injection attempt;
- the `afterConnect` pin.

## 3. Database-level isolation

**No test needed a separate database.** Every test that used to create one ran in a scratch schema.

**Constraints these runs rely on (documented, not weakened):**
- **Serial execution.** Suites run serially (`--runInBand`), and the runner lock excludes a second runner. Two checks read database-wide views: `review`'s `information_schema.columns` query (no schema filter) and the `pg_stat_activity` lock-waiter counts. They see only the current suite's objects and sessions because nothing else runs at the same time.
- **Name check replaced.** `migrations.integration` normally requires a database name containing "test". In runner mode the stronger target and identity checks above replace it.

## 4. Failures: proven pre-existing on main

**Main baseline method.** The tree was temporarily set to `origin/main` for every non-test file that #81 changes. #81's own files were removed. The adapted specs, the helper and the runner were kept. The 15 suites then ran through the runner (`results/81.2d/main-baseline/`), and the tree was restored from HEAD and verified clean.

| Test | Main | Branch | Classification |
|---|---|---|---|
| `review` › migration `202610050000` … reverts only while no reviewer opinion would be lost | fails: `MigrationError`, #99's `202612130000-project-archive-race-hardening` cannot be reverted | fails: the first `migrateDown` reverts #81's `202612140000` (empty, so its conditional `down` succeeds) instead of the expected `202611300000` | **Pre-existing.** The test assumes `202611300000` is still the newest migration. #81's conditional `down` (81.2b) changes the symptom, not the cause (REPORT-81.2b §9) |
| `review` › migration `202611300000` … gives existing votes revision 1 | same | same | **Pre-existing**, same cause |
| `migrations` › keeps the legacy model schema unchanged by the project foundation | fails: 53 extra lines, #99's `legacy_dataset_snapshot_attributions` | fails with a **byte-identical** diff (same hash) | **Pre-existing** (#99) |

**Freeze race (load-sensitive, not a regression).** In one early combined run, `review` › "race: a deletion in flight completes before the freeze" got 409 instead of 200. That run was under heavy load: the suite took 164 s, against about 80 s normally.
- **Why it can fail:** the test waits only 500 ms (`settlesWithin`) before starting the freeze. If the deletion has not reached its freeze guard by then, the freeze wins and the deletion is correctly refused (409). That is the observed symptom.
- **Evidence it is not #81:** the test passed on main, in 2/2 isolated branch runs, and in both later full runs, including the final one. #81 changes nothing on the deletion path before its freeze guard.
- **Action:** the test is unchanged (no timeout raised). It is listed as a risk (§8).

**Jest report on main.** On main Jest could not write its JSON report: `TypeError: Converting circular structure to JSON`, because the `MigrationError` cause references the Sequelize instance. The runner therefore failed with "Jest produced no report" (F15, fail closed). The exact counts are in that run's `console.txt`.

## 5. Complete guarded backend suite (`results/81.2d/full-run/`)

- **Results:** 50 suites; 804 passed, **3 failed (the three in §4)**, **0 skipped**.
- **Annotation suite:** 39/39.
- **Guard:**
  - installed in 50/50 suites;
  - 16 suites connected, every connection to `childbex_81_tester@127.0.0.1:5432/childbex_81_disposable`;
  - 0 refused;
  - no leftover scratch schema.
- **Runner verdict:** FAIL (exit 1), as F15 requires while any test fails. The pre-existing failures are not hidden or excluded.

## 6. Validation

| Check | Result |
|---|---|
| Annotation PostgreSQL regression (`results/81.2d/annotation-run/`) | **PASS** 39/39 |
| Runner self-test | **PASS** |
| Lint (`be`, `libs-schemas`, `libs-constants`) | **PASS**: 0 errors, the same 18 warnings as before, none in a changed file. The first attempt failed `@nx/enforce-module-boundaries` (an `import` from `scripts/`); fixed by loading the helper with `require`, as the annotation suite loads the guard |
| Typecheck (3 projects) | **PASS** |
| Build (`be`) | **PASS** |
| `git diff --check` | **PASS** |
| Sensitive data | Synthetic data only. Evidence logs are redacted (`<tmp>`, `<repo>`, `<home>`). No credentials |
| Cleanup | Test role NOLOGIN; no scratch schemas; no test process left running. The Windows PostgreSQL service was not started by me and was left running |

## 7. Documentation updates

- **81.3 client contract** (DECISIONS "Phase 81.2d"; DESIGN §6 and §7.3):
  - `409 REVIEW_FROZEN`, `409 REVIEW_LOCKED` and `409 MUTATION_OUTCOME_UNKNOWN` must **retain the original idempotency key and identical request body**;
  - the client retries that same attempt and never rebuilds it under a new key;
  - `REVIEW_FROZEN`/`REVIEW_LOCKED` leave `NOT_COMMITTED_CODES`. This supersedes the 81.2b sentence; the spike's `apiContract.mjs` is updated in 81.3.
- **Purge stays disabled; future gates** (DESIGN §10.3, DECISIONS):
  1. revision-bound authorization;
  2. retention timestamp integrity (`deletedAt` can be backdated by direct SQL today);
  3. DELETE behaviour after purge (today it would append a step that I11 refuses: an unhandled 5xx, unreachable while purge is impossible);
  4. a real authorized purge test;
  5. non-owner application role separation.
- **TEST-MATRIX §2e:** per-suite results on the branch and on main.

## 8. Risks

- **R1.** Three pre-existing main failures remain. They belong to #99 follow-ups: the stale migration ordering assumption in `review`, and the legacy schema exclusion list in `migrations`.
- **R2.** The `review` freeze race test is timing-based (500 ms) and can fail under heavy load (§4).
- **R3.** Scratch-mode correctness relies on serial suites and the runner lock (§3).
- **R4.** The purge gates (§7) are all open. Purge fails closed until they are met.
- **R5.** The originals of these suites (`TEST_DATABASE_URL` / `childbex_98_disposable_schema`) were not exercised here, by design. Their code paths are unchanged.

## 9. Commits

| Commit | Content |
|---|---|
| [622bf0f](https://github.com/Rudchyk/childbex/commit/622bf0f) | test(db): scratch-schema target plus runner self-tests |
| [5831d4e](https://github.com/Rudchyk/childbex/commit/5831d4e) | test(db): the 15 suites run in #81 scratch schemas under the runner |
| [e3dc6bd](https://github.com/Rudchyk/childbex/commit/e3dc6bd) | test(db): load the helper with `require` (Nx module boundaries) |
| (HEAD) | docs(dicom): this report, TEST-MATRIX §2e, DESIGN/DECISIONS (81.3 contract, purge gates), evidence under `results/81.2d/` |

## 10. Commands (no credentials)

```sh
node scripts/issue81-postgres-runner.js --self-test
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run --evidence tmp/issue-81/81.2d/full-run
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --run -- --testPathPatterns=integration   # the 16 PostgreSQL suites
CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-postgres-runner.js --cleanup
```
