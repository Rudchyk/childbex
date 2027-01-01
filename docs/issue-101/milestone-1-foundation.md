# Issue #101 — Milestone 1 foundation candidate

**Status:** implementation candidate; real PostgreSQL validation, independent review and owner-approved merge remain required. OD-S01–OD-S08 on [#101](https://github.com/Rudchyk/childbex/issues/101#issuecomment-8262790713) and [#96](https://github.com/Rudchyk/childbex/issues/96#issuecomment-8262793355) govern this work and supersede conflicting Phase F requirements.

## Baseline and archive

Starting integration HEAD: `33bbd091198ccc8f68165fddd8839a883df3e5d3`. Protected feature: `ce1e06c93cde72c411aca0001471395e9d440448`. Approved main: `9ce3aa7af6ee8e674bc9f69d20d79220bfc4d159`. Ending SHA is the commit containing this report, recorded in the handoff. The annotated remote tag `archive/101-pre-simplification-33bbd09` points to the exact starting integration HEAD.

The tag preserves tracked code only. No prior raw synthetic evidence was found under `tmp/issue-101` at preflight; the later DB-free synthetic test creates and removes only its own JSON fixture. Any privately held raw evidence remains subject to OD-F43 and is **not** archived by the tag.

Archived and removed executable paths: cancelled Phase F benchmarks, compact inventory and diagnostic campaigns, mutation campaigns, the retired #81 PostgreSQL runner and E2E stack, and the duplicate connection monkey-patch guards. Historical reports remain in Git with supersession notices. The package's `be:test:integration` entry still points to the sole canonical gate. No production application or migration file changed; accepted Phase B–E functionality and the closed project-import behavior remain in place.

## Harness and fixture changes

The unified gate validates the explicit URL, host, database and role before connecting, then checks PostgreSQL 17.4 and role privileges. The owner-approved role must be isolated from other databases by ordered, role-specific `pg_hba.conf` rules and a later negative connection test. A local persistent campaign lock prevents reruns after a crash, and a simple database advisory lock excludes a simultaneous live campaign. The gate runs all mandatory suites sequentially. It fails on missing, skipped, zero-test, interrupted or failed coverage and on incomplete scratch/session cleanup. It prints one row per suite and retains the Jest JSON result on both success and failure. Scratch helpers preserve OID/owner verification and ordered `RESTRICT` cleanup.

Annotation and project-read now configure `DB_*` and `PGOPTIONS` before their application Sequelize singleton is imported; upload/archival does the same before `jest.resetModules()` and import. A DB-free regression confirms that the actual `pg.Client` constructor reads those startup options. Real connection checks still verify schema identity. The #81 annotation suite uses the complete 20-migration historical prefix; project fixtures use their appropriate earlier prefixes, including the 19-migration prefix before annotations. The full 22-migration physical immutability regression remains mandatory. Legacy `.env.local` and `childbex_98_disposable_schema` branches were removed from affected fixtures. No production guard or migration order was weakened.

The [canonical inventory](../../scripts/postgres-integration-inventory.cjs) contains all **23** required backend suites: 14 database/backfill/cleanup suites and 9 service suites. The gate's inventory self-test fails if a required suite is missing or an extra integration suite appears.

## DB-free validation

The gate inventory self-test passed. The focused harness regression passed 7/7 DB-free tests. The backend unit run passed 43/43 suites and 686 tests, with one existing skipped unit test; the migration registry, migrator and scratch helper suites passed within that run. Both backend app and spec TypeScript checks passed. Script syntax, scoped lint and formatting, and `git diff --check` passed. No PostgreSQL connection or provisioning was performed in this implementation session.

## Remaining validation and limitation

The [operator runbook](milestone-1-operator-runbook.md) proposes role provisioning, role-specific connection isolation, the canonical campaign, cleanup verification and rollback. It has **not** been executed. The owner must authorize provisioning and the real 23-suite campaign, verify isolation from a second database, inspect cleanup, obtain independent review and authorize merge. A local lock does not itself coordinate a different machine; the database advisory lock covers a simultaneous live campaign, and the operator must check for orphaned Jest processes after a crash.

The inherited annotation purge-finality fixture disables three purge-check triggers inside a transaction. The dedicated test role cannot exercise the trigger-enabled positive purge path because the migration requires the separate `childbex_annotation_purger` role, which has not been authorized or provisioned for this campaign. Negative purge authorization and other annotation coverage remain. Replacing that positive fixture while preserving its assertions requires an owner decision on a narrowly scoped test purge identity; no new trigger disabling was added. This is a genuine real-campaign blocker until resolved or explicitly accepted by the owner.
