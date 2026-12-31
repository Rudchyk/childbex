/** Compatibility surface for inherited suites; all lifecycle work is in the
 * canonical OID-verified TypeScript scratch helper. */
'use strict';

const policy = require('./postgres-test-target.cjs');

const enabled = (env = process.env) =>
  env.CHILDBEX_TEST_GATE_VERIFIED === '1' &&
  env.CHILDBEX_TEST_SCRATCH_AUTH === '1';

const createTarget = async (label) => {
  if (!enabled() || !/^[a-z0-9_]{1,24}$/.test(label ?? ''))
    throw Error(
      'Canonical scratch target requires the verified gate and a label.'
    );
  // Jest's SWC transform loads this test-only TypeScript module. Node entry
  // points outside the guarded Jest campaign cannot instantiate this adapter.
  const {
    openCanonicalScratchTarget,
  } = require('../apps/be/src/db/test/legacy-scratch-schema.ts');
  return openCanonicalScratchTarget(process.env.TEST_DATABASE_URL, label);
};

module.exports = { SCRATCH: policy.SCRATCH_SCHEMA, enabled, createTarget };
