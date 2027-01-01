# Milestone 1 PostgreSQL operator runbook (proposed; not executed)

Use only the existing local PostgreSQL **17.4** instance, existing `childbex_test` database, and an existing account. No role, database, server, Docker or `pg_hba.conf` changes are requested. Do not load `.env.local` for the campaign. Use the existing interactive password or approved secret mechanism without printing or committing credentials.

## Scope check before execution

The gate checks the explicit local URL, port 5432, database, connected server identity and account name. It also requires `CHILDBEX_TEST_RUN_AUTH=1`, checks for pre-existing scratch schemas and sessions, and verifies every owned scratch schema's identity before safe `RESTRICT` cleanup.

**Administrator credentials do not provide database-enforced privilege isolation.** A search path and application-level OID checks cannot prevent arbitrary SQL from writing to qualified objects outside scratch schemas when the account is a superuser or owns those objects. The gate therefore refuses superuser, database-owner, elevated and role-membership identities. An existing ordinary account may also have write privileges on other schemas or objects; those privileges are not fully proven absent by the current gate. The owner must verify that the existing account cannot modify any object outside its designated scratch schemas before authorizing a real campaign. If that cannot be established, keep the campaign on HOLD. No connection or provisioning was performed in this implementation session.

## Authorized campaign and recovery

Supply `TEST_DATABASE_URL=postgres://<existing-user>:<password>@<approved-local-host>:5432/childbex_test` through the approved secret mechanism. Set `CHILDBEX_TEST_RUN_AUTH=1`; in WSL also set `CHILDBEX_TEST_WSL_HOST` to the current Windows gateway. Keep `DATABASE_URL`, `DB_*`, other `PG*`, `NODE_OPTIONS`, and legacy `CHILDBEX_81/98/99_*` settings unset. From the repository root:

```sh
npm run be:test:integration -- --self-test
npm run be:test:integration
```

The gate runs all 23 mandatory suites sequentially and retains `tmp/issue-101/postgres-gate-*/jest-report.json`. Verify no `childbex_scratch_*` schema or corresponding session remains. After a failure or interruption, inspect Jest processes, schemas and sessions before manually removing `tmp/issue-101/postgres-campaign.lock`. Never bulk-drop unknown schemas or terminate unknown sessions. If the account's scope check fails, do not run the campaign; no infrastructure rollback is needed because this workflow makes no provisioning changes.
