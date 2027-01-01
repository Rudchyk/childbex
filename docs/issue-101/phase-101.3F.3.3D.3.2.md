> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# F.3.3D.3.2 — Unified PostgreSQL test harness

**Scoped result: CONDITIONAL PASS.** DB-free harness and regression checks pass. PostgreSQL runtime safety and fixture compatibility remain **NOT EVALUATED**. Issue [#101](https://github.com/Rudchyk/childbex/issues/101), epic [#96](https://github.com/Rudchyk/childbex/issues/96). Owner decisions [OD-F34–F43](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8256279111) and [OD-F44–F46](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8259761858) govern this work.

## Pinned provenance

| Item                   | Value                                      |
| ---------------------- | ------------------------------------------ |
| Worktree               | `/home/sergi/projects/childbex`            |
| Candidate branch       | `integration/101-main-compatibility`       |
| Accepted starting HEAD | `ac8027db06a48d4a336b1d4631b726965b890aa9` |
| Protected feature SHA  | `ce1e06c93cde72c411aca0001471395e9d440448` |
| Approved main parent   | `9ce3aa7af6ee8e674bc9f69d20d79220bfc4d159` |

The SSH-agent preflight confirmed the clean assigned worktree, exact local and remote integration HEAD, exact remote parent refs, and both parents as ancestors. No newer main revision was merged. The final commit and remote SHA are in the handoff accompanying this report.

## Existing infrastructure inventory and safety parity

| Concern           | Inherited #101 path                                                     | Inherited #81 path                                               | Canonical result                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Target            | `postgres-test-target.cjs`, exact `childbex_test`, local/WSL address    | `issue81-postgres-guard.js`, fixed old disposable database       | One `childbex_test` contract, exact 17.4, explicit run opt-in and WSL gateway                                                               |
| Role and marker   | Server identity, owner, OID                                             | Unprivileged role, protected database marker and privilege check | Dedicated `childbex_test_runner`, separate database owner, exact comment marker, no escalation flags, memberships or existing-schema access |
| Pre-socket checks | URL and post-connect checks                                             | `pg.Client` and `net.Socket` guard with decision log             | #81 guard installed in every canonical Jest suite, parameterized to the #101 target; all unsafe connections refused before connect          |
| Scratch           | `legacy-scratch-schema.ts` OID/owner, search-path binding               | Multiple schema support                                          | One strict `childbex_scratch_<label>_<16hex>` namespace, run ID and OID/owner record, multi-schema adapter                                  |
| Cleanup           | Ordered transactional `RESTRICT`, external-dependent and session checks | Former broad `CASCADE` helper                                    | #101 cleanup reused for every canonical scratch schema; no automatic orphan cleanup or session termination                                  |
| Execution         | 18 mandatory and 4 optional suites                                      | Sequential run and advisory lock                                 | 23 mandatory suites, sequential Jest, one advisory run lock                                                                                 |
| Verdict           | Positive #101 evidence but incomplete inventory                         | Skipped tests could produce false PASS                           | Exact suite inventory and successful assertion evidence, zero skip/todo/duplicate/unexpected, complete counters and guard/cleanup evidence  |
| Registry          | Canonical 22-entry registry                                             | Historical #81 target                                            | Test-only full or named-prefix selector; #81 prefix 20, review-vote prefix 13                                                               |

`scripts/issue81-postgres-runner.js`, `issue81-jest-db-guard.js` and `issue81-scratch-target.js` remain as historical source. The old executable runner now accepts only its DB-free `--self-test`; its database-operation exports refuse with a migration diagnostic. It cannot run against the old database or report PASS from skipped suites. The inherited #98/#99 fallback branches remain in their spec source for review, but their suites are enabled only by the canonical gate flag and use the canonical adapter. No fallback branch is executable in the guarded campaign.

## Canonical entry points and contract

- `scripts/postgres-integration-gate.js --self-test` runs DB-free inventory and verdict checks. The no-argument gate is the **future, separately authorized** PostgreSQL entry point; it does not provision.
- `scripts/postgres-integration-inventory.cjs` is the sole mandatory suite manifest and checks actual discoverable `apps/be/src/**/*.integration.spec.ts` files for missing, duplicate, unexpected and unclassified paths.
- `scripts/postgres-integration-jest-setup.cjs` installs `postgres-integration-jest-guard.cjs` before each suite. The upload/archive spec reinstalls it after `jest.resetModules()` so the newly loaded `pg.Client` remains guarded.
- `scripts/postgres-test-target.cjs` contains URL, role, marker, address, server identity and connection policy. The gate strips conflicting variables and supplies one verified target. A URL alone cannot authorize a run.
- `apps/be/src/db/test/legacy-scratch-schema.ts` owns every scratch schema. `scripts/postgres-scratch-target.cjs` is a compatibility adapter for #81/#98/#99 specs; it delegates all lifecycle work to the same helper.
- `apps/be/src/db/test/migration-registry.ts` selects the complete canonical 22 entries or every entry through an exact named migration. Unknown, malformed and ambiguous selections fail. Production `migrator.ts` and migration implementations are unchanged.

The gate requires `CHILDBEX_TEST_RUN_AUTH=1`, a URL for the dedicated role at `childbex_test:5432` on loopback or the explicitly authorized current WSL gateway, and no conflicting override. After a future connection, its read-only identity query verifies the actual database, address, port, exact 17.4 version, protected marker, separate owner, least-privilege flags, memberships and effective schema access. No administrative fallback credentials are accepted. The [proposed provisioning runbook](phase-101.3F.3.3D.3.2-provisioning.md) is **NOT AUTHORIZED / NOT EXECUTED**.

## Scratch, session and lock protocol

Creation rejects an existing name, records the new schema's OID, owner, server address and 16-hex run ID, and never adopts a matching name. All admin connections start in `pg_catalog`; workers start with the exact scratch search path and application name. Worker hooks and pool checks verify actual database, server, path, schema OID and owner before use and again on new connections. The adapter supports several independently owned schemas in one suite. Cleanup rechecks identity and run ownership, refuses external dependents or unexpected sessions, drops objects in dependency order with `RESTRICT` inside a transaction, and verifies removal. Leftover schemas or sessions prevent PASS.

A session advisory lock is acquired before any suite and held by the gate connection through sequential Jest execution. Duplicate acquisition fails, ownership is checked before, during and after execution, and release is checked. A lost lock stops the Jest child. No time-based stealing or backend termination occurs. Jest may run deliberate concurrency inside one suite. A timeout, signal, lost lock, failed release or incomplete cleanup prevents PASS. A future runtime stage must verify actual lock and session behavior on the approved server.

## Mandatory suite inventory and F-1 closure

All 23 backend PostgreSQL integration specs are mandatory: the 18 inherited #101 suites, the #81 annotation suite, and all four #98/#99 suites (`db/research-project-foundation`, `db/backfill/research-project`, `services/project-read`, `db/project-archive-race`). The 11 specs resolved during D.3.1 are among the 23. Two script-level `*.integration.spec.ts` files are explicitly classified as benchmark/diagnostic tools and are outside this test campaign: `scripts/issue101-inventory-benchmark.integration.spec.ts` and `scripts/issue101-f33c1-diagnostic.integration.spec.ts`. Discovery checks both source roots and fails if a required or diagnostic file disappears or a new file is unclassified.

F-1 arose because the old #81 guard removed `TEST_DATABASE_URL`; the 11 #101-style suites could then skip, while the old verdict accepted a zero-coverage PASS. The old runner's executable database path is now disabled. The canonical verdict requires each suite's result to contain at least one passed assertion, no skipped/pending/todo assertion, passed suite status, consistent aggregate counters, exact inventory, zero process errors, one guard installation and at least one guarded PostgreSQL connection per suite, and clean post-run schema/session evidence. Synthetic regression results reproduce all-skipped, one-skipped, zero-test and missing-suite cases and all fail.

## DB-free validation and limits

The canonical gate self-test passes. Nine Node harness regressions cover target policy and server identity, refusal before an injected connector, actual parameterized pg/net guard, inventory, strict verdict and advisory lock, including child interruption on lock loss. Four focused Jest unit suites pass all 28 tests. Backend scratch tests cover namespace, OID/owner/run checks, collision refusal, dependency and session refusal, worker binding and unsafe sync SQL. Registry tests prove full, #81 and earlier prefixes. Backend application and spec TypeScript checks pass. Script syntax and scoped Prettier checks pass. Scoped ESLint returns no errors; it reports an unused historical function in the disabled legacy runner and an unavailable cached Nx project graph. The old runner `--run` path refuses before connecting.

No real PostgreSQL connection, integration suite, migration, benchmark, Docker operation or SQL provisioning ran. No `.env.local` was read. The proposed role and marker cannot be considered provisioned or runtime-verified. Future PostgreSQL execution requires separate authorization under OD-F42, with DBA review of the proposed privilege model and manual review of any pre-existing scratch schemas or sessions.

## Deferred semantic findings

- **H-1:** Full-registry physical immutability guards can reject #81/#98/#99 Project-linked Image fixture changes with SQLSTATE 23514. Research-project needs additional triage.
- **F-2:** The inherited #81 annotation fixture disables purge-check triggers. D.3.3 must seek an equivalent trigger-enabled test before any separate owner request; this fixture was not executed here.
- **F-3 / M-1:** Annotation historical setup still filters a migration and its rollback expectations assume an older final migration. D.3.3 must use the explicit named-prefix infrastructure and correct fixture assertions.
- **L-1–L-4:** Remain deferred under OD-F34–F46. No production service, trigger or migration implementation was changed.

F.3.3D.3.3 is a separate authorized stage. This candidate is not a production or release approval.
