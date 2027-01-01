/** Refuse direct suite execution outside the canonical campaign. */
'use strict';

const policy = require('./postgres-test-target.cjs');
const problems = policy.checkSuiteEnvironment(
  process.env,
  policy.approvedHost()
);
if (problems.length) throw Error(problems.join(' '));
