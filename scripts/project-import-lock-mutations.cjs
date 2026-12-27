/** #101.3E.4.2: guarded, sequential mutations in a disposable source copy. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const dotenv = require('dotenv');
const target = require('./postgres-test-target.cjs');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-e4-mut-'));
const source = path.join(temp, 'apps/be/src');
fs.mkdirSync(path.dirname(source), { recursive: true });
fs.cpSync(path.join(root, 'apps/be/src'), source, { recursive: true });
fs.symlinkSync(
  path.join(root, 'node_modules'),
  path.join(temp, 'node_modules'),
  'dir'
);
fs.symlinkSync(path.join(root, 'libs'), path.join(temp, 'libs'), 'dir');
fs.mkdirSync(path.join(temp, 'scripts'));
fs.copyFileSync(
  path.join(__dirname, 'postgres-test-target.cjs'),
  path.join(temp, 'scripts/postgres-test-target.cjs')
);
const swc = JSON.parse(
  fs.readFileSync(path.join(root, 'apps/be/.spec.swcrc'), 'utf8')
);
swc.swcrc = false;
swc.module = { type: 'commonjs' };
const config = {
  rootDir: temp,
  testEnvironment: 'node',
  transform: { '^.+\\.[jt]sx?$': ['@swc/jest', swc] },
  transformIgnorePatterns: ['/node_modules/(?!slug/)'],
  moduleNameMapper: {
    '^@libs/helpers$': '<rootDir>/libs/helpers/src/index.ts',
    '^@libs/constants$': '<rootDir>/libs/constants/src/index.ts',
    '^@libs/schemas$': '<rootDir>/libs/schemas/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
};
const reviewFile = path.join(source, 'services/review.service.ts');
const hierarchyFile = path.join(source, 'services/hierarchy.service.ts');
const original = new Map([
  [reviewFile, fs.readFileSync(reviewFile, 'utf8')],
  [hierarchyFile, fs.readFileSync(hierarchyFile, 'utf8')],
]);
const specs = {
  publication: path.join(
    source,
    'services/project-import-publication.integration.spec.ts'
  ),
  review: path.join(source, 'services/review.integration.spec.ts'),
};
const withoutCompletionKey = (text) => {
  const start = text.indexOf(
    '    const [{ locked }] = await sequelize.query',
    text.indexOf('export const completeSeriesReview')
  );
  const end = text.indexOf('    if (\n      !(await findOwnedSeries', start);
  if (start < 0 || end < 0 || start >= end)
    throw Error('Completion key mutation anchor missing');
  return text.slice(0, start) + text.slice(end);
};
const mutations = [
  {
    id: 'early-hierarchy-and-key',
    spec: 'publication',
    test: 'serializes actual review-complete service against publication',
    file: reviewFile,
    mutate: (text) =>
      withoutCompletionKey(text).replace(
        'lockHierarchy: true,',
        'lockHierarchy: false,'
      ),
    evidence: /KNOWN_ROLLBACK|Deadlock|deadlock/,
  },
  {
    id: 'patient-key-share',
    spec: 'review',
    test: 'keeps ownership valid when completion precedes Patient trash',
    file: hierarchyFile,
    mutate: (text) =>
      text.replace(
        'AND "deletedAt" IS NULL FOR SHARE',
        'AND "deletedAt" IS NULL FOR KEY SHARE'
      ),
    evidence: /Expected: true[\s\S]*Received: false/,
  },
  {
    id: 'key-only',
    spec: 'review',
    test: 'fails a mixed Image-first physical writer before it can invert',
    file: reviewFile,
    mutate: withoutCompletionKey,
    evidence: /project_physical_write_serial|constraint/,
  },
  {
    id: 'shared-to-exclusive',
    spec: 'review',
    test: 'allows parallel completions for different patients under shared import locks',
    file: reviewFile,
    mutate: (text) => {
      const start = text.indexOf('export const completeSeriesReview');
      const before = text.slice(0, start);
      const after = text
        .slice(start)
        .replace(
          'pg_try_advisory_xact_lock_shared(:key)',
          'pg_try_advisory_xact_lock(:key)'
        );
      return before + after;
    },
    evidence: /acquired|holders|Expected:/,
  },
];

const getUrl = () => {
  const local = dotenv.parse(
    fs.readFileSync(path.join(root, 'apps/be/.env.local'))
  );
  return target.effectiveUrl(
    process.env.TEST_DATABASE_URL || local.TEST_DATABASE_URL
  );
};
const catalog = async (connection) => {
  const { rows } = await connection.query(
    "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'issue101_%' ORDER BY nspname"
  );
  return rows.map((row) => row.nspname);
};
const run = (mutation, phase, databaseUrl) => {
  const report = path.join(temp, `${mutation.id}-${phase}.json`);
  const result = spawnSync(
    process.execPath,
    [
      require.resolve('jest/bin/jest'),
      '--config',
      JSON.stringify(config),
      '--runInBand',
      '--silent',
      '--json',
      `--outputFile=${report}`,
      '--runTestsByPath',
      specs[mutation.spec],
      '-t',
      mutation.test,
    ],
    {
      cwd: temp,
      env: {
        ...process.env,
        TEST_DATABASE_URL: databaseUrl,
        CHILDBEX_TEST_SCRATCH_AUTH: '1',
      },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
    }
  );
  if (result.error || !fs.existsSync(report))
    throw Error(
      `${mutation.id} ${phase}: bounded test did not produce a report`
    );
  const data = JSON.parse(fs.readFileSync(report, 'utf8'));
  if (
    data.numRuntimeErrorTestSuites ||
    data.testResults.some((suite) => suite.testExecError)
  )
    throw Error(`${mutation.id} ${phase}: setup or compilation failure`);
  const selected = data.testResults
    .flatMap((suite) => suite.assertionResults)
    .filter((test) => test.fullName.includes(mutation.test));
  if (selected.length !== 1)
    throw Error(
      `${mutation.id} ${phase}: expected one selected assertion, got ${selected.length}`
    );
  return {
    status: selected[0].status,
    failure: selected[0].failureMessages.join('\n'),
    exit: result.status,
  };
};

(async () => {
  try {
    const databaseUrl = getUrl();
    const connection = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 10_000,
    });
    await connection.connect();
    try {
      const identity = (
        await connection.query(
          "SELECT current_database() AS database, host(inet_server_addr()) AS address, inet_server_port() AS port, current_setting('server_version') AS version"
        )
      ).rows[0];
      if (
        target.checkConnection(identity).length ||
        identity.version !== '17.4'
      )
        throw Error('Unauthorized PostgreSQL mutation target');
      const initialSchemas = await catalog(connection);
      for (const mutation of mutations.filter(
        (item) =>
          !process.argv.slice(2).length ||
          process.argv.slice(2).includes(item.id)
      )) {
        const baseline = run(mutation, 'baseline', databaseUrl);
        if (baseline.status !== 'passed' || baseline.exit !== 0)
          throw Error(`${mutation.id}: baseline did not pass`);
        const previous = original.get(mutation.file);
        const changed = mutation.mutate(previous);
        if (changed === previous)
          throw Error(`${mutation.id}: mutation did not change source`);
        fs.writeFileSync(mutation.file, changed);
        let mutant;
        try {
          mutant = run(mutation, 'mutated', databaseUrl);
        } finally {
          fs.writeFileSync(mutation.file, previous);
        }
        if (
          mutant.status !== 'failed' ||
          mutant.exit === 0 ||
          !mutation.evidence.test(mutant.failure)
        )
          throw Error(
            `${mutation.id}: mutant survived or failed outside the intended assertion`
          );
        const remaining = await catalog(connection);
        if (JSON.stringify(remaining) !== JSON.stringify(initialSchemas))
          throw Error(
            `${mutation.id}: operation-owned scratch cleanup incomplete`
          );
        console.log(
          `${mutation.id}: baseline PASS; mutant DETECTED by intended assertion; scratch cleanup PASS`
        );
      }
    } finally {
      await connection.end().catch(() => undefined);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
