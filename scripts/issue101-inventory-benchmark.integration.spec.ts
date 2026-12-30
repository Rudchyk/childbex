/** F.3.3B-only synthetic benchmark. Never run in F.3.3A. */
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { statfsSync } from 'node:fs';
import { QueryTypes, Sequelize } from 'sequelize';
import {
  openLegacyScratch,
  type LegacyScratch,
} from '../apps/be/src/db/test/legacy-scratch-schema';

const fixture =
  require('./issue101-inventory-fixture.cjs') as typeof import('./issue101-inventory-fixture.cjs');
const bounded =
  require('./issue101-inventory-bounded.cjs') as typeof import('./issue101-inventory-bounded.cjs');
const launcher =
  require('./issue101-inventory-benchmark.cjs') as typeof import('./issue101-inventory-benchmark.cjs');
const safety =
  require('./issue101-benchmark-safety.cjs') as typeof import('./issue101-benchmark-safety.cjs');
const catalog =
  require('./issue101-benchmark-catalog.cjs') as typeof import('./issue101-benchmark-catalog.cjs');
const verification =
  require('./issue101-inventory-verify.cjs') as typeof import('./issue101-inventory-verify.cjs');
const memory =
  require('./issue101-benchmark-memory.cjs') as typeof import('./issue101-benchmark-memory.cjs');
const tail =
  require('./issue101-benchmark-tail.cjs') as typeof import('./issue101-benchmark-tail.cjs');
const target = require('./postgres-test-target.cjs');
const MiB = 1024 * 1024;
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
};
const summary = (values: number[]) => ({
  n: values.length,
  p50: percentile(values, 0.5),
  p95: percentile(values, 0.95),
  p99: values.length >= 1000 ? percentile(values, 0.99) : null,
  max: Math.max(...values),
});
const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  const value = await fn();
  return [value, performance.now() - start];
};

jest.setTimeout(60 * 60 * 1000);

it('measures synthetic inventory only in an operation-owned guarded scratch schema', async () => {
  // This gate runs before the first database-driver connection, including direct Jest invocation.
  const config = launcher.assertExecutionPreflight({
    benchmarkAuth: process.env.CHILDBEX_F33B_BENCH_AUTH,
    scratchAuth: process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    capacityAuth: process.env.CHILDBEX_F33B_CAPACITY_AUTH,
    databaseUrl: process.env.TEST_DATABASE_URL,
    memoryMiB: process.env.CHILDBEX_F33B_MEMORY_MIB,
    diskMiB: process.env.CHILDBEX_F33B_DISK_MIB,
    walMiB: process.env.CHILDBEX_F33B_WAL_MIB,
    capacityEvidencePath: process.env.CHILDBEX_F33B_CAPACITY_EVIDENCE_PATH,
    capacityEvidenceSha256: process.env.CHILDBEX_F33B_CAPACITY_EVIDENCE_SHA256,
    screenReportPath: process.env.CHILDBEX_F33B_SCREEN_REPORT_PATH,
    screenReportSha256: process.env.CHILDBEX_F33B_SCREEN_REPORT_SHA256,
    mode: process.env.CHILDBEX_F33B_MODE,
    representation: process.env.CHILDBEX_F33B_REPRESENTATION,
  });
  let scratch: LegacyScratch | undefined;
  let worker: Sequelize | undefined;
  let audit: Sequelize | undefined;
  let schema: string | undefined;
  let primaryError: Error | undefined;
  const cleanupErrors: string[] = [];
  const measurementDeadlineMs = Number(
    process.env.CHILDBEX_F33B_MEASUREMENT_DEADLINE_MS
  );
  const finalDeadlineMs = Number(process.env.CHILDBEX_F33B_FINAL_DEADLINE_MS);
  if (
    !Number.isSafeInteger(measurementDeadlineMs) ||
    !Number.isSafeInteger(finalDeadlineMs) ||
    measurementDeadlineMs <= Date.now() ||
    finalDeadlineMs - measurementDeadlineMs < safety.LIMITS.cleanupMs
  )
    throw Error('Invalid measurement and cleanup deadlines');
  const report: Record<string, unknown> = {
    phase: 'F.3.3B',
    mode: config.mode,
    seed: fixture.SEED,
    fixtureVersion: config.representation === 'compact' ? 2 : 1,
    representation: config.representation,
    candidateBytes: fixture.CANDIDATE_BYTES,
    maxImages: fixture.MAX_IMAGES,
    iterations: config.iterations,
    node: process.version,
    postgresVersion: '17.4 (guard verified)',
    pgClientVersion: require('pg/package.json').version,
    sequelizeVersion: require('sequelize/package.json').version,
    platform: process.platform,
    kernel: os.release(),
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model,
    cpus: os.cpus().length,
    totalMemoryMiB: Math.floor(os.totalmem() / MiB),
    budgetsMiB: {
      memory: config.memoryMiB,
      disk: config.diskMiB,
      wal: config.walMiB,
    },
    capacityEvidence: config.capacityEvidence,
    localTempFilesystem: (() => {
      const x = statfsSync(os.tmpdir());
      return { type: x.type, blockSize: x.bsize, availableBlocks: x.bavail };
    })(),
    percentile: 'nearest-rank; p99 omitted when n < 1000',
    walAttribution:
      'pg_current_wal_lsn is server-global; delta is an upper bound only when isolated',
    fixtureLimitation: 'Representative table, not the final F migration',
  };
  report.candidateId = tail.identity(report);
  if (config.screenEvidence) report.tailSelection = config.screenEvidence;
  const initialMemory = process.memoryUsage();
  const peak = { rss: initialMemory.rss, heapUsed: initialMemory.heapUsed };
  let activeShapeMemory: ReturnType<typeof memory.scope> | undefined;
  const memorySampler = setInterval(() => {
    const now = process.memoryUsage();
    peak.rss = Math.max(peak.rss, now.rss);
    peak.heapUsed = Math.max(peak.heapUsed, now.heapUsed);
    activeShapeMemory?.sample();
  }, 10);
  const auditSql = `SELECT current_database() AS db,
    current_setting('server_version') AS version,
    inet_server_port()::int AS port, host(inet_server_addr()) AS host,
    current_setting('search_path') AS path`;
  const catalogSnapshot = async () =>
    audit!.transaction(
      {
        isolationLevel: 'REPEATABLE READ',
        readOnly: true,
      } as import('sequelize').TransactionOptions,
      async (tx) => {
        await audit!.query('SET TRANSACTION READ ONLY', { transaction: tx });
        return catalog.snapshot((sql: string) =>
          audit!.query(sql, { type: QueryTypes.SELECT, transaction: tx })
        );
      }
    );
  let globalWalStart = '';
  const resourceSnapshot = async () => {
    const [lsn] = await audit!.query<{ lsn: string }>(
      'SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn',
      { type: QueryTypes.SELECT }
    );
    const [delta] = await audit!.query<{ bytes: string }>(
      'SELECT pg_catalog.pg_wal_lsn_diff($1::pg_lsn,$2::pg_lsn)::text AS bytes',
      { bind: [lsn.lsn, globalWalStart], type: QueryTypes.SELECT }
    );
    let diskBytes = 0;
    if (schema) {
      const rows = await audit!.query<{ bytes: string }>(
        `SELECT pg_catalog.pg_total_relation_size(c.oid)::text AS bytes
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname=$1 AND c.relkind IN ('r','p','m','S')`,
        { bind: [schema], type: QueryTypes.SELECT }
      );
      diskBytes = rows.reduce((total, x) => total + Number(x.bytes), 0);
    }
    return {
      walBytes: Number(delta.bytes),
      diskBytes,
      rssBytes: process.memoryUsage().rss,
      availableMemoryBytes: os.freemem(),
    };
  };
  const checkpoint = async (unit: 'setup' | 'single' | 'wave' | 'cleanup') => {
    const snapshot = await resourceSnapshot();
    const check = safety.snapshotCheck(
      snapshot,
      {
        ...config,
        measurementDeadlineMs,
      },
      unit
    );
    report.lastResourceCheck = check;
    return check;
  };
  try {
    audit = new Sequelize(config.url, {
      logging: false,
      pool: { max: 1, min: 0 },
      dialectOptions: {
        connectionTimeoutMillis: 5000,
        options:
          '-c search_path=pg_catalog -c statement_timeout=15000 -c lock_timeout=2000',
      },
    });
    audit.addHook('afterConnect', async (connection: unknown) => {
      const client = connection as {
        query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
        end(): Promise<void>;
      };
      try {
        const rows = (await client.query(auditSql)).rows;
        const row = rows[0];
        if (
          rows.length !== 1 ||
          row.version !== '17.4' ||
          row.path !== 'pg_catalog' ||
          target.checkConnection(
            { database: row.db, address: row.host, port: row.port },
            config.gateway
          ).length
        )
          throw Error('Unsafe benchmark audit connection');
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
    });
    const before = await catalogSnapshot();
    if (before.operationSchemas !== 0 || before.operationSessions !== 0)
      throw Error('Pre-existing Issue 101 scratch operation');
    report.preCatalog = before;
    globalWalStart = (
      await audit.query<{ lsn: string }>(
        'SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn',
        { type: QueryTypes.SELECT }
      )
    )[0].lsn;
    await checkpoint('setup');
    scratch = await openLegacyScratch(config.url, 'inventory_bench', {
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 15000,
      lockTimeoutMillis: 2000,
    });
    schema = scratch.schema;
    if (!/^issue101_e3d_inventory_bench_[0-9a-f]{16}$/.test(schema))
      throw Error('Unexpected scratch schema');
    const [owned] = await audit.query<{ oid: number; owner: number }>(
      `SELECT oid::int AS oid,nspowner::int AS owner FROM pg_catalog.pg_namespace
       WHERE nspname=$1 AND nspowner=current_user::regrole`,
      { bind: [schema], type: QueryTypes.SELECT }
    );
    if (!owned) throw Error('Operation scratch identity not verified');
    report.schemaEvidence = {
      name: schema,
      oid: owned.oid,
      owner: owned.owner,
    };
    process.stdout.write(
      `F33B_OPERATION_EVIDENCE ${JSON.stringify(report.schemaEvidence)}\n`
    );
    worker = new Sequelize(config.url, {
      logging: false,
      pool: { max: 8, min: 0 },
      dialectOptions: {
        connectionTimeoutMillis: 5000,
        options: `-c search_path=${schema} -c application_name=${schema} -c statement_timeout=15000 -c lock_timeout=2000`,
      },
    });
    await scratch.verifyWorker(worker);
    const q = `"${schema}"."inventory_fixture"`;
    await worker.query(`CREATE TABLE ${q} (
      id uuid PRIMARY KEY, upload_id uuid NOT NULL, generation bigint NOT NULL,
      state text NOT NULL, state_version integer NOT NULL,
      inventory_bytes bytea NOT NULL CHECK (octet_length(inventory_bytes) <= ${
        128 * MiB
      }),
      inventory_sha256 bytea NOT NULL CHECK (octet_length(inventory_sha256)=32))`);
    await worker.query(`CREATE TABLE "${schema}"."candidate_guard" (
      id uuid PRIMARY KEY,
      inventory_bytes bytea NOT NULL CHECK (octet_length(inventory_bytes) <= ${fixture.CANDIDATE_BYTES}))`);
    await checkpoint('setup');
    const boundary = JSON.parse(
      (
        await bounded.generate(
          { boundary: true, representation: config.representation },
          { memoryMiB: config.memoryMiB }
        )
      ).bytes.toString('utf8')
    );
    report.boundary = boundary;
    if (boundary.representation !== config.representation || !boundary.below)
      throw Error('Representation boundary evidence incomplete');
    await checkpoint('setup');
    const below = await bounded.generate(
      {
        count: boundary.below.count,
        shape: 'mixed',
        entropy: 'incompressible',
        representation: config.representation,
      },
      { memoryMiB: config.memoryMiB }
    );
    if (
      below.bytes.length !== boundary.below.bytes ||
      below.sha256 !== boundary.below.sha256 ||
      below.bytes.length > fixture.CANDIDATE_BYTES
    )
      throw Error('Below-bound fixture length or digest mismatch');
    let above: Awaited<ReturnType<typeof bounded.generate>> | undefined;
    if (boundary.above) {
      await checkpoint('setup');
      above = await bounded.generate(
        {
          count: boundary.above.count,
          shape: 'mixed',
          entropy: 'incompressible',
          representation: config.representation,
        },
        { memoryMiB: config.memoryMiB }
      );
      if (
        above.bytes.length !== boundary.above.bytes ||
        above.sha256 !== boundary.above.sha256 ||
        above.bytes.length <= fixture.CANDIDATE_BYTES
      )
        throw Error('Above-bound fixture length or digest mismatch');
    }
    if (!above) {
      await checkpoint('setup');
      const synthetic = JSON.parse(
        (
          await bounded.generate(
            { boundary: true, representation: 'legacy' },
            { memoryMiB: config.memoryMiB }
          )
        ).bytes.toString('utf8')
      );
      if (!synthetic.above) throw Error('Synthetic CHECK probe unavailable');
      above = await bounded.generate(
        {
          count: synthetic.above.count,
          shape: 'mixed',
          entropy: 'incompressible',
          representation: 'legacy',
        },
        { memoryMiB: config.memoryMiB }
      );
      report.syntheticCheckGuard = {
        representation: 'legacy',
        relationToCandidate: 'separate synthetic CHECK rejection only',
        count: synthetic.above.count,
        bytes: above.bytes.length,
      };
    }
    await checkpoint('setup');
    await worker.query(
      `INSERT INTO "${schema}"."candidate_guard" VALUES ($1,$2)`,
      { bind: [below.value.operationId, below.bytes] }
    );
    await worker.query(`TRUNCATE TABLE "${schema}"."candidate_guard"`);
    await checkpoint('setup');
    let aboveRejected = false;
    try {
      await worker.query(
        `INSERT INTO "${schema}"."candidate_guard" VALUES ($1,$2)`,
        { bind: [above.value.operationId, above.bytes] }
      );
    } catch (error) {
      aboveRejected =
        (error as { parent?: { code?: string } }).parent?.code === '23514';
    }
    if (!aboveRejected) throw Error('Overbound candidate was not rejected');
    await checkpoint('setup');
    const wal = async () =>
      (
        await worker!.query<{ lsn: string }>(
          'SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn',
          { type: QueryTypes.SELECT }
        )
      )[0].lsn;
    const lsnDiff = async (end: string, start: string) =>
      Number(
        (
          await worker!.query<{ bytes: string }>(
            'SELECT pg_catalog.pg_wal_lsn_diff($1::pg_lsn,$2::pg_lsn)::text AS bytes',
            { bind: [end, start], type: QueryTypes.SELECT }
          )
        )[0].bytes
      );
    await checkpoint('setup');
    const warmup = await bounded.generate(
      {
        count: 1000,
        shape: 'mixed',
        entropy: 'incompressible',
        representation: config.representation,
      },
      { memoryMiB: config.memoryMiB }
    );
    await worker.query(
      `INSERT INTO ${q} VALUES ($1,$2,$3,'PREPARED',1,$4,$5)`,
      {
        bind: [
          warmup.value.operationId,
          warmup.value.uploadId,
          warmup.value.generation,
          warmup.bytes,
          Buffer.from(warmup.sha256, 'hex'),
        ],
      }
    );
    const [warmRead] = await worker.query<{
      inventory_bytes: Buffer;
      inventory_sha256: Buffer;
    }>(`SELECT inventory_bytes,inventory_sha256 FROM ${q} WHERE id=$1`, {
      bind: [warmup.value.operationId],
      type: QueryTypes.SELECT,
    });
    verification.verify({
      bytes: warmRead?.inventory_bytes,
      storedDigest: warmRead?.inventory_sha256,
      expectedDigest: warmup.sha256,
      representation: config.representation,
      expected: {
        count: 1000,
        shape: 'mixed',
        entropy: 'incompressible',
        seed: fixture.SEED,
      },
    });
    await worker.query(`TRUNCATE TABLE ${q}`);
    await checkpoint('setup');
    const shapes =
      config.mode === 'screen'
        ? ['new', 'borrowed', 'mixed'].flatMap((shape) =>
            ['compressible', 'incompressible'].map((entropy) => ({
              shape,
              entropy,
            }))
          )
        : [
            (() => {
              const [shape, entropy] =
                config.screenEvidence!.scenario.split('/');
              return { shape, entropy };
            })(),
          ];
    const results = [];
    for (const { shape, entropy } of shapes) {
      await checkpoint('single');
      const shapeMemory = memory.scope();
      activeShapeMemory = shapeMemory;
      const sample = await bounded.generate(
        {
          count: fixture.MAX_IMAGES,
          shape,
          entropy,
          representation: config.representation,
        },
        { memoryMiB: config.memoryMiB }
      );
      const generationMs = sample.generationMs;
      const validationMs = sample.validationMs;
      const serializationMs = sample.serializationMs;
      const hashingMs = sample.hashingMs;
      await checkpoint('single');
      const parsedStart = performance.now();
      const expected = {
        count: fixture.MAX_IMAGES,
        shape,
        entropy,
        seed: fixture.SEED,
      };
      const verified = verification.verify({
        bytes: sample.bytes,
        storedDigest: Buffer.from(sample.sha256, 'hex'),
        expectedDigest: sample.sha256,
        representation: config.representation,
        expected,
      });
      const fullVerificationMs = performance.now() - parsedStart;
      shapeMemory.sample();
      const shapeResult: Record<string, unknown> = {
        shape,
        entropy,
        bytes: sample.bytes.length,
        sha256: sample.sha256,
        generationMs,
        validationMs,
        serializationMs,
        hashingMs,
        parseMs: verified.phaseMs.parse,
        reconstructionMs: verified.phaseMs.reconstruction,
        fullVerificationMs,
        fullVerification: verified,
        childMemory: sample.childMemory,
        parentGenerationMemory: sample.parentMemory,
        childPeakRssMiB: sample.childPeakRssMiB,
        rssIncrementMiB: Math.max(
          0,
          sample.childPeakRssMiB - sample.childBaselineRssMiB,
          sample.aggregateIncrementMiB
        ),
      };
      shapeResult.candidateFits =
        sample.bytes.length <= fixture.CANDIDATE_BYTES;
      if (!shapeResult.candidateFits) {
        // A representative DB CHECK rejects an oversized row, while the
        // separate bounded fixture table still measures its actual cost.
        let rejected = false;
        try {
          await worker.query(
            `INSERT INTO "${schema}"."candidate_guard" VALUES ($1,$2)`,
            { bind: [sample.value.operationId, sample.bytes] }
          );
        } catch (error) {
          rejected =
            (error as { parent?: { code?: string } }).parent?.code === '23514';
        }
        if (!rejected)
          throw Error('Candidate guard did not reject oversized inventory');
        shapeResult.oversizeRejected = true;
      }
      await checkpoint('single');
      const insertMs: number[] = [],
        readMs: number[] = [],
        rawReadMs: number[] = [],
        updateMs: number[] = [];
      const lockAcquireMs: number[] = [],
        lockLowerMs: number[] = [],
        lockUpperMs: number[] = [];
      const placedMs: number[] = [];
      let storage: Record<string, string> | undefined;
      const walStart = await wal();
      for (let n = 0; n < config.iterations; n++) {
        await checkpoint('single');
        const [, insert] = await timed(() =>
          worker!.query(
            `INSERT INTO ${q} VALUES ($1,$2,$3,'PREPARED',1,$4,$5)`,
            {
              bind: [
                sample.value.operationId,
                sample.value.uploadId,
                sample.value.generation,
                sample.bytes,
                Buffer.from(sample.sha256, 'hex'),
              ],
            }
          )
        );
        insertMs.push(insert);
        if (n === 0) {
          const [row] = await worker.query<{
            table_bytes: string;
            toast_bytes: string;
            column_bytes: string;
          }>(
            `SELECT pg_catalog.pg_total_relation_size('${q}'::regclass)::text AS table_bytes,
              pg_catalog.pg_total_relation_size(c.reltoastrelid)::text AS toast_bytes,
              pg_catalog.pg_column_size(f.inventory_bytes)::text AS column_bytes
             FROM pg_catalog.pg_class c JOIN ${q} f ON true WHERE c.oid='${q}'::regclass LIMIT 1`,
            { type: QueryTypes.SELECT }
          );
          storage = row;
        }
        const [, read] = await timed(async () => {
          const [rows, raw] = await timed(() =>
            worker!.query<{
              inventory_bytes: Buffer;
              inventory_sha256: Buffer;
            }>(
              `SELECT inventory_bytes,inventory_sha256 FROM ${q} WHERE id=$1`,
              {
                bind: [sample.value.operationId],
                type: QueryTypes.SELECT,
              }
            )
          );
          rawReadMs.push(raw);
          if (rows.length !== 1) throw Error('Missing journal inventory row');
          verification.verify({
            bytes: rows[0].inventory_bytes,
            storedDigest: rows[0].inventory_sha256,
            expectedDigest: sample.sha256,
            representation: config.representation,
            expected,
          });
        });
        readMs.push(read);
        const txStart = performance.now();
        await worker!.transaction(async (tx) => {
          const [[acquired], acquire] = await timed(() =>
            worker!.query<{ at: Date }>(
              `SELECT clock_timestamp() AS at FROM ${q} WHERE id=$1 FOR UPDATE`,
              {
                bind: [sample.value.operationId],
                type: QueryTypes.SELECT,
                transaction: tx,
              }
            )
          );
          lockAcquireMs.push(acquire);
          const [, update] = await timed(() =>
            worker!.query(
              `UPDATE ${q} SET state='PLACING',state_version=2 WHERE id=$1`,
              { bind: [sample.value.operationId], transaction: tx }
            )
          );
          updateMs.push(update);
          const [ending] = await worker!.query<{ at: Date }>(
            'SELECT clock_timestamp() AS at',
            { type: QueryTypes.SELECT, transaction: tx }
          );
          lockLowerMs.push(ending.at.getTime() - acquired.at.getTime());
        });
        lockUpperMs.push(performance.now() - txStart);
        const [, placed] = await timed(() =>
          worker!.transaction(async (tx) => {
            await worker!.query(`SELECT id FROM ${q} WHERE id=$1 FOR UPDATE`, {
              bind: [sample.value.operationId],
              transaction: tx,
            });
            await worker!.query(
              `UPDATE ${q} SET state='PLACED',state_version=3 WHERE id=$1`,
              { bind: [sample.value.operationId], transaction: tx }
            );
          })
        );
        placedMs.push(placed);
        await worker!.query(`TRUNCATE TABLE ${q}`); // exact operation-owned fixture only
        await checkpoint('single');
      }
      const walEnd = await wal();
      shapeResult.status = 'MEASURED';
      activeShapeMemory = undefined;
      const shapeMemoryResult = shapeMemory.result();
      shapeResult.memory = shapeMemoryResult;
      shapeResult.rssIncrementMiB = Math.max(
        Number(shapeResult.rssIncrementMiB),
        shapeMemoryResult.incrementMiB.rss,
        shapeMemoryResult.simultaneousIncrementMiB
      );
      shapeResult.latencyMs = {
        insert: summary(insertMs),
        rawRead: summary(rawReadMs),
        readAndVerify: summary(readMs),
        stateUpdate: summary(updateMs),
        lockAcquire: summary(lockAcquireMs),
        lockHoldLower: summary(lockLowerMs),
        lockHoldUpper: summary(lockUpperMs),
        placedTransaction: summary(placedMs),
      };
      shapeResult.globalWalDeltaBytes = await lsnDiff(walEnd, walStart);
      shapeResult.storageBytes = storage;
      if (Number(storage?.table_bytes ?? 0) > config.diskMiB * MiB)
        throw Error('Scratch relation disk budget exceeded');
      if (
        results.reduce(
          (total, row) => total + Number(row.globalWalDeltaBytes ?? 0),
          Number(shapeResult.globalWalDeltaBytes)
        ) >
        config.walMiB * MiB
      )
        throw Error('WAL budget exceeded');
      results.push(shapeResult);
    }
    report.shapes = results;
    // Eight independent rows/connections; insert/read results are not a same-row lock test.
    const concurrent: Array<{
      bytes: Buffer;
      sha256: string;
      operationId: string;
      uploadId: string;
      generation: string;
      seed: string;
    }> = [];
    const concurrentMemory = memory.scope();
    activeShapeMemory = concurrentMemory;
    const concurrentShape =
      config.mode === 'tail'
        ? config.screenEvidence!.scenario.split('/')[0]
        : 'mixed';
    const concurrentEntropy =
      config.mode === 'tail'
        ? config.screenEvidence!.scenario.split('/')[1]
        : 'incompressible';
    for (let i = 0; i < launcher.CONCURRENT_IMPORTS; i++) {
      await checkpoint('wave');
      const seed = `${fixture.SEED}-worker-${i}`;
      const x = await bounded.generate(
        {
          count: fixture.MAX_IMAGES,
          shape: concurrentShape,
          entropy: concurrentEntropy,
          seed,
          representation: config.representation,
        },
        { memoryMiB: config.memoryMiB }
      );
      concurrent.push({
        bytes: x.bytes,
        sha256: x.sha256,
        operationId: x.value.operationId,
        uploadId: x.value.uploadId,
        generation: x.value.generation,
        seed,
      });
    }
    await checkpoint('wave');
    if (concurrent.every((x) => x.bytes.length <= 128 * MiB)) {
      const concurrentWalStart = await wal();
      const insertSamples: number[] = [],
        readSamples: number[] = [],
        rawReadSamples: number[] = [];
      const waves = launcher.SCREEN_ITERATIONS;
      for (let wave = 0; wave < waves; wave++) {
        await checkpoint('wave');
        const insertedResults = await Promise.allSettled(
          concurrent.map((x) =>
            timed(() =>
              worker!.query(
                `INSERT INTO ${q} VALUES ($1,$2,$3,'PREPARED',1,$4,$5)`,
                {
                  bind: [
                    x.operationId,
                    x.uploadId,
                    x.generation,
                    x.bytes,
                    Buffer.from(x.sha256, 'hex'),
                  ],
                }
              )
            )
          )
        );
        const insertFailure = insertedResults.find(
          (x) => x.status === 'rejected'
        );
        if (insertFailure)
          throw (insertFailure as PromiseRejectedResult).reason;
        const inserted = insertedResults.map(
          (x) => (x as PromiseFulfilledResult<[unknown, number]>).value
        );
        insertSamples.push(...inserted.map((x) => x[1]));
        const readResults = await Promise.allSettled(
          concurrent.map((x) =>
            timed(async () => {
              const [rows, raw] = await timed(() =>
                worker!.query<{
                  inventory_bytes: Buffer;
                  inventory_sha256: Buffer;
                }>(
                  `SELECT inventory_bytes,inventory_sha256 FROM ${q} WHERE id=$1`,
                  { bind: [x.operationId], type: QueryTypes.SELECT }
                )
              );
              rawReadSamples.push(raw);
              if (rows.length !== 1)
                throw Error('Missing concurrent inventory row');
              verification.verify({
                bytes: rows[0].inventory_bytes,
                storedDigest: rows[0].inventory_sha256,
                expectedDigest: x.sha256,
                representation: config.representation,
                expected: {
                  count: fixture.MAX_IMAGES,
                  shape: concurrentShape,
                  entropy: concurrentEntropy,
                  seed: x.seed,
                },
              });
            })
          )
        );
        const readFailure = readResults.find((x) => x.status === 'rejected');
        if (readFailure) throw (readFailure as PromiseRejectedResult).reason;
        const read = readResults.map(
          (x) => (x as PromiseFulfilledResult<[unknown, number]>).value
        );
        readSamples.push(...read.map((x) => x[1]));
        await worker.query(`TRUNCATE TABLE ${q}`);
        await checkpoint('wave');
        if (process.memoryUsage().rss > config.memoryMiB * MiB)
          throw Error('Aggregate memory budget exceeded');
      }
      const baseline = results.find(
        (x) => x.shape === concurrentShape && x.entropy === concurrentEntropy
      );
      const baseLatency = baseline?.latencyMs as
        | { insert: { p95: number }; readAndVerify: { p95: number } }
        | undefined;
      report.concurrent = {
        imports: concurrent.length,
        waves,
        insertMs: summary(insertSamples),
        readMs: summary(readSamples),
        rawReadMs: summary(rawReadSamples),
        p95VersusSingle: baseLatency
          ? {
              insert: percentile(insertSamples, 0.95) / baseLatency.insert.p95,
              read:
                percentile(readSamples, 0.95) / baseLatency.readAndVerify.p95,
            }
          : null,
        memory: concurrentMemory.result(),
      };
      activeShapeMemory = undefined;
      const globalWalTotal =
        results.reduce(
          (total, row) => total + Number(row.globalWalDeltaBytes ?? 0),
          0
        ) + (await lsnDiff(await wal(), concurrentWalStart));
      report.globalWalTotalBytes = globalWalTotal;
      if (globalWalTotal > config.walMiB * MiB)
        throw Error('WAL budget exceeded');
    } else report.concurrent = { status: 'FIXTURE_LIMIT_EXCEEDED' };
    if (process.memoryUsage().rss > config.memoryMiB * MiB)
      throw Error('Aggregate memory budget exceeded');
    report.memory = {
      initialRssMiB: initialMemory.rss / MiB,
      peakSampledRssMiB: peak.rss / MiB,
      peakSampledHeapMiB: peak.heapUsed / MiB,
      processMaxRssMiB: process.resourceUsage().maxRSS / 1024,
      note: 'Linux maxRSS is process high-water mark; 10 ms heap sampling may miss short peaks',
    };
    report.measurementsCompleted = true;
  } catch (error) {
    primaryError = error as Error;
    report.abortReason = primaryError.message;
  } finally {
    clearInterval(memorySampler);
    activeShapeMemory = undefined;
    if (audit && globalWalStart) {
      try {
        await checkpoint('cleanup');
      } catch (error) {
        report.safetyError = `cleanup admission: ${(error as Error).message}`;
      }
    }
    try {
      await worker?.close();
    } catch (error) {
      cleanupErrors.push(`worker close: ${(error as Error).message}`);
    }
    if (scratch && !cleanupErrors.length) {
      try {
        await scratch.close(); // exact owned-schema OID/owner/dependency RESTRICT helper
      } catch (error) {
        cleanupErrors.push(`scratch cleanup: ${(error as Error).message}`);
      }
    }
    if (audit) {
      try {
        const after = await catalogSnapshot();
        report.postCatalog = after;
        const before = report.preCatalog as { sha256: string } | undefined;
        if (
          !before ||
          before.sha256 !== after.sha256 ||
          after.operationSchemas !== 0 ||
          after.operationSessions !== 0
        )
          cleanupErrors.push(
            'Public catalog identity or operation cleanup mismatch'
          );
        if (globalWalStart) {
          const used = await resourceSnapshot();
          report.walAccounting = {
            globalConsumedBytes: used.walBytes,
            remainingBudgetBytes: config.walMiB * MiB - used.walBytes,
            note: 'Server-global generated WAL, not retained WAL disk occupancy or exclusive attribution',
          };
          if (used.walBytes > config.walMiB * MiB)
            report.safetyError =
              'Final cumulative WAL exceeded budget, including cleanup';
        }
      } catch (error) {
        cleanupErrors.push(
          `post-run catalog/WAL evidence: ${(error as Error).message}`
        );
      }
      try {
        await audit.close();
      } catch (error) {
        cleanupErrors.push(`audit close: ${(error as Error).message}`);
      }
    }
    report.cleanup = {
      status: cleanupErrors.length ? 'FAILED_OR_UNVERIFIED' : 'CLEAN',
      errors: cleanupErrors,
    };
    report.status =
      !primaryError &&
      !cleanupErrors.length &&
      !report.safetyError &&
      report.measurementsCompleted
        ? 'MEASURED_REPRESENTATIVE_FIXTURE'
        : 'ABORTED';
    report.screening = safety.verdict(report);
    report.outcomes = safety.outcomes(report);
    report.completedAt = new Date().toISOString();
    process.stdout.write(`F33B_BENCHMARK_REPORT ${JSON.stringify(report)}\n`);
  }
  if (primaryError || cleanupErrors.length || report.safetyError)
    throw new AggregateError(
      [
        primaryError,
        ...cleanupErrors.map((x) => Error(x)),
        report.safetyError && Error(String(report.safetyError)),
      ].filter(Boolean),
      'Benchmark measurement or cleanup failed; retain exact operation evidence'
    );
});
