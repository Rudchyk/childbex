# Milestone 1 PostgreSQL operator runbook (proposed; not executed)

Use the existing Windows PostgreSQL **17.4** server and its existing `childbex_test` database. A DBA must approve the role and host rules before any command below. No new database, server, Docker service or global `PUBLIC` revocation is required. Use synthetic fixtures only.

## Provisioning by the DBA

1. Record the existing `pg_hba.conf` and database ACL. Confirm the server address, port 5432, database owner, current WSL client IP (if used), and absence of an existing `childbex_test_runner` role. These commands are proposed for an administrator's `psql` session; replace `<DBA>` with the approved administrator:

   ```sh
   psql -X -v ON_ERROR_STOP=1 -h <approved-server-host> -p 5432 -U <DBA> -d postgres
   ```

   ```sql
   SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname='childbex_test';
   SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
     FROM pg_roles WHERE rolname='childbex_test_runner';
   CREATE ROLE childbex_test_runner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
   GRANT CONNECT, CREATE ON DATABASE childbex_test TO childbex_test_runner;
   ```

   Set the role password using `\password childbex_test_runner` in `psql`; never put it in shell history, a SQL script or a repository file. If the role already exists, inspect its flags, memberships, ownership and ACLs before making any change.

2. Insert **role-specific** rules _before_ general `host` rules in the Windows server's `pg_hba.conf`. Use only the approved source IP for this test workstation. The WSL client IP may differ from the Windows gateway address used in `TEST_DATABASE_URL`:

   ```conf
   host  childbex_test  childbex_test_runner  <approved-client-ip>/32  scram-sha-256
   host  all             childbex_test_runner  0.0.0.0/0                reject
   host  all             childbex_test_runner  ::/0                     reject
   ```

   Use `/128` for an IPv6 allow address. Add another narrow allow line only for an explicitly approved loopback or WSL source. Confirm line order with `SELECT * FROM pg_hba_file_rules;`, then reload the configuration using the administrator's normal service procedure or `SELECT pg_reload_conf();`. `pg_hba.conf` is the cross-database boundary: non-superuser status alone does not prevent access through default `PUBLIC CONNECT` grants. Do not revoke `PUBLIC` globally.

3. From the test workstation, confirm a connection as `childbex_test_runner` to `childbex_test` succeeds, and a connection with the same role to a second existing database is refused. Confirm the role has no memberships or ownership of another database. Use an interactive password prompt or an owner-approved secret store. Never print the URL or password. If negative isolation cannot be proven, do not run the campaign.

## Canonical campaign and cleanup

Set `TEST_DATABASE_URL=postgres://childbex_test_runner:<password>@<approved-host>:5432/childbex_test` through the approved secret mechanism, `CHILDBEX_TEST_RUN_AUTH=1`, and in WSL `CHILDBEX_TEST_WSL_HOST=<current-Windows-gateway>`. Keep `DATABASE_URL`, `DB_*`, other `PG*`, `NODE_OPTIONS`, and legacy `CHILDBEX_81/98/99_*` settings unset. From the repository root:

```sh
npm run be:test:integration -- --self-test
npm run be:test:integration
```

The gate runs exactly 23 mandatory suites sequentially, prints per-suite counts, and keeps `tmp/issue-101/postgres-gate-*/jest-report.json` after success or failure. Confirm zero remaining `childbex_scratch_*` schemas and sessions with `application_name` beginning `childbex_scratch_`; inspect any residue individually. A failed or interrupted run may leave `tmp/issue-101/postgres-campaign.lock`. Confirm no Jest child remains and review scratch state before manually removing that lock. Never bulk-drop unknown schemas or terminate unknown sessions.

## Recovery

If provisioning must be rolled back, first ensure no test run or owned scratch schema remains. As the DBA, remove only the newly added `pg_hba.conf` lines and reload. Then revoke the role-specific grants with `REVOKE CONNECT, CREATE ON DATABASE childbex_test FROM childbex_test_runner;` and disable login with `ALTER ROLE childbex_test_runner NOLOGIN;`. Drop the role only after reviewing its ownership and dependencies. Restore the recorded ACL and `pg_hba.conf` if the new rules changed existing access. Retain JSON results and synthetic evidence for owner review.
