/** One session-level advisory lock for the whole canonical campaign. */
'use strict';

const { RUN_LOCK_KEY } = require('./postgres-test-target.cjs');

const acquireRunLock = async (client) => {
  const result = await client.query(
    'SELECT pg_try_advisory_lock($1) AS locked',
    [RUN_LOCK_KEY]
  );
  if (result.rows?.length !== 1 || result.rows[0].locked !== true)
    throw Error('Another integration campaign holds the run lock.');
  let released = false;
  return {
    async assertOwned() {
      if (released) throw Error('Integration run lock has been released.');
      const state = await client.query(
        "SELECT count(*)::int AS count FROM pg_catalog.pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted"
      );
      if (state.rows?.length !== 1 || state.rows[0].count !== 1)
        throw Error('Integration run lock ownership changed.');
    },
    async release() {
      if (released) throw Error('Integration run lock was already released.');
      const result = await client.query(
        'SELECT pg_advisory_unlock($1) AS unlocked',
        [RUN_LOCK_KEY]
      );
      released = true;
      if (result.rows?.length !== 1 || result.rows[0].unlocked !== true)
        throw Error('Integration run lock release failed.');
    },
  };
};

module.exports = { acquireRunLock };
