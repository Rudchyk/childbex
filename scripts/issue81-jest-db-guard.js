/**
 * Issue #81 Phase 81.2b: Jest setupFilesAfterEnv module, injected only by
 * scripts/issue81-postgres-runner.js. Runs before every test file and makes
 * every PostgreSQL connection of that file go to the authorized database
 * only (see issue81-postgres-guard.js). Refuses to run outside the runner.
 */
'use strict';

const path = require('node:path');
const guard = require('./issue81-postgres-guard');

if (process.env.CHILDBEX_81_RUNNER !== 'verified' || guard.checkOptIn(process.env).length) {
  throw new Error('issue81-jest-db-guard is only loaded by scripts/issue81-postgres-runner.js.');
}

guard.installConnectionGuard({
  pg: require('pg'),
  net: require('node:net'),
  fs: require('node:fs'),
  log: process.env.CHILDBEX_81_GUARD_LOG,
  suite: path.relative(path.resolve(__dirname, '..'), expect.getState().testPath ?? '').split(path.sep).join('/'),
});
