/** Installed before every canonical PostgreSQL integration spec. */
'use strict';

const path = require('node:path');
const policy = require('./postgres-test-target.cjs');
const network = require('./issue81-postgres-guard.js');

const installCanonicalJestGuard = (installationKind = 'installed') => {
  if (!['installed', 'reinstalled'].includes(installationKind))
    throw Error('Invalid canonical guard installation kind');
  const gateway = policy.approvedHost();
  const problems = policy.checkSuiteEnvironment(process.env, gateway);
  if (problems.length)
    throw Error(`Canonical PostgreSQL suite refused: ${problems.join(' ')}`);
  const host = policy.transportHost(
    new URL(process.env.TEST_DATABASE_URL).hostname
  );
  const root = path.resolve(__dirname, '..');
  const suite = path
    .relative(root, expect.getState().testPath ?? '')
    .split(path.sep)
    .join('/');
  network.installConnectionGuard({
    pg: require('pg'),
    net: require('node:net'),
    fs: require('node:fs'),
    log: process.env.CHILDBEX_TEST_GUARD_LOG,
    suite,
    targetCheck: (config) => policy.checkSuiteConnection(config, host),
    socketCheck: (config) => policy.checkSuiteSocket(config, host),
    refuseSocketPath: true,
    installationKind,
  });
};

module.exports = { installCanonicalJestGuard };
