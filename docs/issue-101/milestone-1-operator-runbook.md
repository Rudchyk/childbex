# Milestone 1 PostgreSQL operator runbook (proposed; not executed)

Use only the existing Windows PostgreSQL **17.4** server and existing `childbex_test` database. DBA provisioning and the real campaign remain on HOLD pending separate owner authorization. Record the original database ACL and `pg_hba.conf` first. Do not change global `PUBLIC` privileges or other databases.

## Provisioning sequence for an authorized DBA

1. Connect as the approved administrator, using an interactive password prompt:

   ```sh
   psql -X -v ON_ERROR_STOP=1 -h <approved-server-host> -p 5432 -U <DBA> -d postgres
   ```

   Verify the database owner and check **separately** whether either role exists:

   ```sql
   SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname='childbex_test';
   SELECT rolname FROM pg_roles WHERE rolname='childbex_test_runner';
   SELECT rolname FROM pg_roles WHERE rolname='childbex_annotation_purger';
   ```

   Stop if `childbex_test_runner` already exists. Stop if `childbex_annotation_purger` exists; purge is deliberately disabled and its absence must be confirmed. Do not continue to `CREATE ROLE` or `GRANT` until both checks have the expected empty result and the owner approves the target.

2. Create the role **NOLOGIN**, without elevated flags or memberships. Set its password with `\password childbex_test_runner` inside `psql`, never in shell history or a repository file. Grant only the needed privileges on the existing database:

   ```sql
   CREATE ROLE childbex_test_runner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
   GRANT CONNECT, CREATE, TEMPORARY ON DATABASE childbex_test TO childbex_test_runner;
   ```

3. Insert role-specific rules **before** general host rules in the Windows server's `pg_hba.conf`. Use the actual approved client source address for each local/WSL source; it may differ from the Windows gateway in `TEST_DATABASE_URL`:

   ```conf
   host  childbex_test  childbex_test_runner  <approved-IPv4-client>/32  scram-sha-256
   host  all             childbex_test_runner  0.0.0.0/0                  reject
   host  all             childbex_test_runner  ::/0                       reject
   ```

   Add a narrow `/128` allow line for an approved IPv6 source if needed. With the role still NOLOGIN, inspect `SELECT * FROM pg_hba_file_rules;`: the new lines must be in the intended order and **no row may have a non-null `error`**. Correct errors before reloading. Reload using the DBA's service procedure or `SELECT pg_reload_conf();`; verify the new rules are effective, then enable the role:

   ```sql
   ALTER ROLE childbex_test_runner LOGIN;
   ```

4. From **every allowed source address**, verify that the role can reach `childbex_test` and that the same role with the same valid password is rejected by `pg_hba.conf` when targeting a second existing database. The negative result must say `pg_hba.conf` rejection, not password authentication failure. Check the role flags, memberships and lack of ownership of other databases. If any check fails, keep the campaign blocked. Non-superuser status alone does not prevent access through default `PUBLIC CONNECT` grants.

## Canonical campaign and cleanup

Set `TEST_DATABASE_URL=postgres://childbex_test_runner:<password>@<approved-host>:5432/childbex_test` through the approved secret mechanism, `CHILDBEX_TEST_RUN_AUTH=1`, and in WSL `CHILDBEX_TEST_WSL_HOST=<current-Windows-gateway>`. Keep `DATABASE_URL`, `DB_*`, other `PG*`, `NODE_OPTIONS`, and legacy `CHILDBEX_81/98/99_*` settings unset. From the repository root:

```sh
npm run be:test:integration -- --self-test
npm run be:test:integration
```

The gate runs all 23 mandatory suites sequentially and retains `tmp/issue-101/postgres-gate-*/jest-report.json`. Confirm no remaining `childbex_scratch_*` schemas or sessions with an application name beginning `childbex_scratch_`. A failed or interrupted campaign may leave `tmp/issue-101/postgres-campaign.lock`. Inspect processes, schemas and sessions before manually removing that lock. Never bulk-drop unknown schemas or terminate unknown sessions.

## Recovery or rollback

First confirm no test run or owned scratch schema remains. **Set `ALTER ROLE childbex_test_runner NOLOGIN;` before removing the new host rules.** Then remove only those rules, validate `pg_hba_file_rules` for errors, and reload. Revoke only this role's grants with `REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE childbex_test FROM childbex_test_runner;`. Drop the role only after reviewing ownership and dependencies. Restore the recorded ACL and host rules if provisioning affected existing access. Retain JSON results and synthetic evidence for owner review.
