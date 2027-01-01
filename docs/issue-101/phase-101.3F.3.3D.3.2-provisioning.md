> **Historical record.** Milestone 1 and OD-S01–OD-S08 supersede old Phase F and PostgreSQL runner commands here. Use `docs/issue-101/milestone-1-operator-runbook.md` for current test instructions.

# Proposed PostgreSQL test-target provisioning runbook

**NOT AUTHORIZED / NOT EXECUTED.** This is a proposal for owner and DBA review. It contains no credentials and grants no permission to run SQL. The only supported target is the existing Windows PostgreSQL **17.4** database `childbex_test`; no new instance or database is proposed.

## Decisions required before any execution

1. Confirm the existing `childbex_test` database contains only synthetic test data and identify its administrator owner. The runtime role must never own the database.
2. Confirm Windows loopback and the specific current WSL gateway are the only client addresses. Authorize the exact gateway value for each future run. Do not infer an arbitrary interface.
3. Approve a dedicated `childbex_test_runner` login secret through the owner's secure local channel. Do not put it in source, reports, command arguments or this document.
4. Confirm the `public` schema and every existing application schema can be made inaccessible to the runtime role, including privileges inherited through `PUBLIC`, without affecting other users. If this cannot be done, the harness must remain blocked pending a revised owner decision.
5. Approve the immutable database comment marker below and name the DBA account that owns and can change it. The runtime role cannot own the database or receive privileges that let it alter the comment.

## Proposed DBA transaction (review before use)

The DBA must adapt the statements to the existing owners and grants after an inventory. This is **proposed SQL, NOT EXECUTED**. Replace the password placeholder only through a secure channel. Never paste a real password into a shared log.

```sql
-- Connect as the authorized DBA to the existing childbex_test only.
-- Verify current_database() = 'childbex_test' and server_version = '17.4' first.
CREATE ROLE childbex_test_runner LOGIN PASSWORD '<securely supplied secret>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
COMMENT ON DATABASE childbex_test IS
  'ChildBEx synthetic integration target: childbex_test; owner-authorized';
GRANT CONNECT, CREATE ON DATABASE childbex_test TO childbex_test_runner;
-- After auditing effects on other principals, deny inherited access to
-- public and every pre-existing application schema. Exact REVOKEs depend
-- on the existing grant inventory. Do not use a broad, unreviewed REVOKE.
REVOKE ALL ON SCHEMA public FROM childbex_test_runner;
```

The role should have no memberships, no ownership of existing schemas or objects, and no database-wide object privileges. Its `CREATE` on this one database allows it to create schemas it owns; it needs no ownership of the database. A DBA must verify that `PUBLIC` grants do not restore `USAGE` or `CREATE` on `public` or other existing schemas. Existing scratch schemas require individual owner review; the harness refuses to adopt or remove them.

## DBA and runtime verification before a future run

- As DBA, inspect the database owner and comment, role flags and memberships, schema ACLs and effective `PUBLIC` grants. Confirm no pre-existing `childbex_scratch_*` schema or session remains. Do not automatically drop or terminate any object or session.
- As the unprivileged role, run a read-only identity check equivalent to `IDENTITY_SQL` in `scripts/postgres-test-target.cjs`. It must report database `childbex_test`, exact PostgreSQL `17.4`, approved address and port 5432, the exact marker, a separate database owner, all six forbidden role flags false, no memberships, database `CONNECT` and `CREATE`, no `public` or other existing-schema access.
- Verify the role cannot change the database comment, create another database, create roles, bypass RLS, or access application schemas. Failed permission probes must use synthetic targets only and need their own later execution approval.
- Store the approved role URL in `TEST_DATABASE_URL` for the guarded future campaign and set `CHILDBEX_TEST_RUN_AUTH=1`. On WSL, set `CHILDBEX_TEST_WSL_HOST` to the verified current gateway. The gate refuses conflicting `DB_*`, `PG*`, `DATABASE_URL`, legacy opt-ins and runner overrides.
- A separately authorized runtime stage must execute the canonical gate, inspect its JSON evidence, verify every mandatory suite ran, and inspect cleanup and lock release. A failed or interrupted run requires owner review of any leftover schema or session. There is no automatic recovery or lock stealing.

**No provisioning, database connection, fixture execution or credential access occurred in F.3.3D.3.2.**
