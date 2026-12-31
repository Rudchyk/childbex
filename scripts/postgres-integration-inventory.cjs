/** One mandatory inventory for the canonical guarded PostgreSQL campaign. */
'use strict';

const { readdirSync } = require('node:fs');
const path = require('node:path');

const SPEC_ROOTS = Object.freeze(['apps/be/src', 'scripts']);
const REQUIRED_SUITES = Object.freeze([
  'apps/be/src/db/backfill/dicom-metadata.integration.spec.ts',
  'apps/be/src/db/backfill/research-project.integration.spec.ts',
  'apps/be/src/db/backfill/review-state.integration.spec.ts',
  'apps/be/src/db/backfill/study-series.integration.spec.ts',
  'apps/be/src/db/cleanup/duplicate-sop.integration.spec.ts',
  'apps/be/src/db/cluster-removal.integration.spec.ts',
  'apps/be/src/db/migrations.integration.spec.ts',
  'apps/be/src/db/project-archive-race.integration.spec.ts',
  'apps/be/src/db/project-import-intent.integration.spec.ts',
  'apps/be/src/db/project-import-lock-preflight.integration.spec.ts',
  'apps/be/src/db/project-linked-physical-immutability.integration.spec.ts',
  'apps/be/src/db/research-project-foundation.integration.spec.ts',
  'apps/be/src/db/sop-unique.integration.spec.ts',
  'apps/be/src/db/test/legacy-scratch-schema.integration.spec.ts',
  'apps/be/src/services/annotations/annotation.integration.spec.ts',
  'apps/be/src/services/dataset-snapshot/dataset-snapshot.integration.spec.ts',
  'apps/be/src/services/hierarchy.integration.spec.ts',
  'apps/be/src/services/instance-dedup.integration.spec.ts',
  'apps/be/src/services/project-import-publication.integration.spec.ts',
  'apps/be/src/services/project-read.integration.spec.ts',
  'apps/be/src/services/review.integration.spec.ts',
  'apps/be/src/services/strict-import/identity-plan.integration.spec.ts',
  'apps/be/src/services/upload-sessions/project-upload-archive.integration.spec.ts',
]);
const DIAGNOSTIC_SUITES = Object.freeze([
  'scripts/issue101-f33c1-diagnostic.integration.spec.ts',
  'scripts/issue101-inventory-benchmark.integration.spec.ts',
]);

const discoverSuites = (root) =>
  SPEC_ROOTS.flatMap((directory) =>
    readdirSync(path.join(root, directory), { recursive: true })
      .map((file) => `${directory}/${String(file).split(path.sep).join('/')}`)
      .filter((file) => file.endsWith('.integration.spec.ts'))
  ).sort();

const inventoryProblems = (
  discovered,
  required = REQUIRED_SUITES,
  diagnostic = DIAGNOSTIC_SUITES
) => {
  const problems = [];
  for (const [kind, paths] of [
    ['Required', required],
    ['Diagnostic', diagnostic],
    ['Discovered', discovered],
  ]) {
    const seen = new Set();
    for (const file of paths) {
      if (seen.has(file))
        problems.push(`${kind} integration suite is duplicated: ${file}`);
      seen.add(file);
    }
  }
  const actual = new Set(discovered);
  const expected = new Set([...required, ...diagnostic]);
  if (expected.size !== required.length + diagnostic.length)
    problems.push('Integration suite is both required and diagnostic.');
  for (const file of expected)
    if (!actual.has(file))
      problems.push(`Classified integration suite is missing: ${file}`);
  for (const file of actual)
    if (!expected.has(file))
      problems.push(`Integration suite is not classified: ${file}`);
  return problems;
};

module.exports = {
  SPEC_ROOTS,
  REQUIRED_SUITES,
  DIAGNOSTIC_SUITES,
  discoverSuites,
  inventoryProblems,
};
