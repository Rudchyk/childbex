# Issue #101 — Milestone 1 foundation candidate

**Status:** implementation candidate; real PostgreSQL validation, independent review and owner-approved merge remain required. OD-S01–OD-S08 on [#101](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8262790713) and [#96](https://github.com/Rudchyk/childbex/issues/96#issuecomment-8262793355) govern this work and supersede conflicting Phase F requirements.

## Baseline and archive

Starting integration HEAD: `33bbd091198ccc8f68165fddd8839a883df3e5d3`. Protected feature: `ce1e06c93cde72c411aca0001471395e9d440448`. Approved main: `9ce3aa7af6ee8e674bc9f69d20d79220bfc4d159`. Ending SHA is the commit containing this report, recorded in the handoff. The annotated remote tag `archive/101-pre-simplification-33bbd09` points to the exact starting integration HEAD.

The tag preserves tracked code only. No prior raw synthetic evidence was found under `tmp/issue-101` at preflight; the later DB-free synthetic test creates and removes only its own JSON fixture. Any privately held raw evidence remains subject to OD-F43 and is **not** archived by the tag.

Archived and removed executable paths: cancelled Phase F benchmarks, compact inventory and diagnostic campaigns, mutation campaigns, the retired #81 PostgreSQL runner and E2E stack, and the duplicate connection monkey-patch guards. OD-S10 subsequently restored the independent `bench.mjs` and `workstation.mjs` browser helpers. Historical reports remain in Git with supersession notices. The package's `be:test:integration` entry still points to the sole canonical gate. No production application or migration file changed; accepted Phase B–E functionality and the closed project-import behavior remain in place.

## Harness and fixture changes

The unified gate validates the explicit URL, host, database and role before connecting, then checks PostgreSQL 17.4 and role privileges. The latest owner decision uses an existing local account without role provisioning or `pg_hba.conf` edits. The gate still refuses elevated identities; account privileges outside scratch remain an execution blocker until verified. A local persistent campaign lock prevents reruns after a crash, and a simple database advisory lock excludes a simultaneous live campaign. The gate runs all mandatory suites sequentially. It fails on missing, skipped, zero-test, interrupted or failed coverage and on incomplete scratch/session cleanup. It prints one row per suite and retains the Jest JSON result on both success and failure. Scratch helpers preserve OID/owner verification and ordered `RESTRICT` cleanup.

Annotation and project-read now configure `DB_*` and `PGOPTIONS` before their application Sequelize singleton is imported; upload/archival does the same before `jest.resetModules()` and import. A DB-free regression confirms that the actual `pg.Client` constructor reads those startup options. Real connection checks still verify schema identity. The #81 annotation suite uses the complete 20-migration historical prefix; project fixtures use their appropriate earlier prefixes, including the 19-migration prefix before annotations. The full 22-migration physical immutability regression remains mandatory. Legacy `.env.local` and `childbex_98_disposable_schema` branches were removed from affected fixtures. No production guard or migration order was weakened.

The [canonical inventory](../../scripts/postgres-integration-inventory.cjs) contains all **23** required backend suites: 14 database/backfill/cleanup suites and 9 service suites. The gate's inventory self-test fails if a required suite is missing or an extra integration suite appears.

## DB-free validation

The gate inventory self-test passed. The focused harness regression passed 7/7 DB-free tests. The backend unit run passed 43/43 suites and 686 tests, with one existing skipped unit test; the migration registry, migrator and scratch helper suites passed within that run. Both backend app and spec TypeScript checks passed. Script syntax, scoped lint and formatting, and `git diff --check` passed. No PostgreSQL connection or provisioning was performed in this implementation session.

## Remaining validation and limitation

The [operator runbook](milestone-1-operator-runbook.md) now describes existing local credentials, the scope check, the canonical campaign and cleanup. It has **not** been executed. The owner must verify the existing account cannot write outside scratch, authorize the real 23-suite campaign, inspect cleanup, obtain independent review and authorize merge. A local lock does not itself coordinate a different machine; the database advisory lock covers a simultaneous live campaign, and the operator must check for orphaned Jest processes after a crash.

Under OD-S09, the inherited annotation fixture that disables three purge-check triggers is retained solely as **post-purge state** evidence. Its test title now says so. Trigger-enabled refusal tests and existing assertions remain; no new trigger disabling was added. The `childbex_annotation_purger` role is intentionally absent and production purge remains disabled. A real authorized purge test, including hardening of the existing unpinned purge role-check `search_path`, is a mandatory **purge-enabling gate**, not Milestone 1 acceptance evidence.

## Focused remediation (OD-S09–OD-S12)

Starting remediation SHA: `4f5fd07537bc93091a8434c8242d97d0addacfa3`; the ending SHA is the commit containing this update, recorded in the handoff. OD-S11 registers a gate-client error listener before connection, records lock-client loss as a campaign failure, waits for the active Jest child to settle, and does not start the next suite. The gate retains available per-suite and aggregate JSON and summary rows, and avoids post-loss ownership queries or destructive cleanup. One DB-free regression injects loss while the first Jest child is active and confirms no second child starts. The existing campaign lock remains for manual recovery after failure.

The remediation's focused DB-free harness passed 8/8 tests; the 23-suite inventory self-test, changed script syntax, backend spec TypeScript check, scoped lint and formatting, and diff check passed. The previous 43-suite backend unit result above was not rerun because production code and its unit behavior did not change.

OD-S10 restores the archived F25 benchmark and workstation browser helpers with their existing dependencies; no browser benchmark was run. [EVIDENCE-81](../issue-81/EVIDENCE-81.md) records the deferred ports of persistence, recovery and disabled-mode scenarios before their release gates. F25 remains open. OD-S12 corrects the [operator runbook](milestone-1-operator-runbook.md): NOLOGIN before host-rule setup, separate existing-role check, error-free HBA validation before reload, LOGIN only afterward, same-password HBA rejection from each approved source, explicit TEMPORARY grant, absence of the purge role, and NOLOGIN before rollback of host rules. No DBA command was executed.

The project-read full-registry extension (L-2) is deferred to Milestone 2. Cross-database isolation remains an operator verification (L-3). Independent delta acceptance, separately authorized provisioning, all 23 real PostgreSQL suites and verified cleanup remain pending. Raw evidence archive OD-F43 remains pending; the Git tag covers tracked source only.

## Existing local role decision

The fixed `childbex_test_runner` name and dedicated-role/HBA provisioning instructions were removed. Explicit local credentials, including an existing administrator account, pass URL syntax and host checks. This is **not** authorization to execute with administrator privileges: the current gate refuses superuser, database-owner, elevated and membership identities. Search-path pinning, schema ownership checks and safe cleanup do not restrict arbitrary SQL issued under an administrator account; qualified writes outside scratch remain possible. Ordinary existing accounts may also hold such grants. No real campaign is allowed until the account's inability to modify objects outside owned scratch schemas is verified. The previous protected candidate, 23-suite inventory, production code and migrations remain unchanged.
