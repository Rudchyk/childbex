/** F.3.3C.1-only synthetic diagnostic; never a Screen or Tail acceptance run. */
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  performance,
  monitorEventLoopDelay,
  PerformanceObserver,
} from 'node:perf_hooks';
import { statfsSync } from 'node:fs';
import { QueryTypes, Sequelize } from 'sequelize';
import {
  openLegacyScratch,
  type LegacyScratch,
} from '../apps/be/src/db/test/legacy-scratch-schema';

const pg = require('pg');
const protocol = require('pg-protocol');
const fixture = require('./issue101-inventory-fixture.cjs');
const bounded = require('./issue101-inventory-bounded.cjs');
const verification = require('./issue101-inventory-verify.cjs');
const memory = require('./issue101-benchmark-memory.cjs');
const safety = require('./issue101-benchmark-safety.cjs');
const catalog = require('./issue101-benchmark-catalog.cjs');
const target = require('./postgres-test-target.cjs');
const diagnostic = require('./issue101-f33c1-diagnostic.cjs');
const codec = require('./issue101-f33c1-codec.cjs');
const MiB = 1024 * 1024;
const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const nowMemory = () => {
  const x = process.memoryUsage();
  return Object.fromEntries(
    ['rss', 'heapUsed', 'external', 'arrayBuffers'].map((k) => [
      k,
      x[k as keyof NodeJS.MemoryUsage] / MiB,
    ])
  );
};
const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  const result = await fn();
  return [result, performance.now() - start];
};
const expected = (seed: string) => ({
  count: fixture.MAX_IMAGES,
  shape: 'mixed',
  entropy: 'incompressible',
  seed,
});
type Sample = {
  bytes: Buffer;
  sha256: string;
  value: { operationId: string; uploadId: string; generation: string };
};
type Client = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(input: string | Record<string, unknown>): Promise<any>;
};

/** The installed pg binary bytea default is a lossy string parser. */
const queryInventory = async (
  client: Client,
  sql: string,
  id: string,
  binary: boolean
) => {
  const decodeMs: number[] = [];
  const types = {
    getTypeParser(oid: number, format: string) {
      if (oid !== 17) return pg.types.getTypeParser(oid, format);
      if (format !== (binary ? 'binary' : 'text'))
        throw Error('Negotiated bytea result format differs from request');
      const parser = binary
        ? (value: Buffer) => value
        : pg.types.getTypeParser(17, 'text');
      return (value: Buffer | string) => {
        const start = performance.now();
        const result = parser(value);
        decodeMs.push(performance.now() - start);
        if (!Buffer.isBuffer(result)) throw Error('Lossy bytea parser result');
        return result;
      };
    },
  };
  const [result, rawMs] = await timed(() =>
    client.query({
      text: sql,
      values: [id],
      binary,
      types,
    })
  );
  if (
    result.rows.length !== 1 ||
    result.fields.length !== 2 ||
    result.fields.some(
      (field: { dataTypeID: number; format: string }) =>
        field.dataTypeID !== 17 || field.format !== (binary ? 'binary' : 'text')
    ) ||
    decodeMs.length !== 2
  )
    throw Error('Result shape, bytea OID or negotiated format is unsafe');
  return {
    row: result.rows[0] as {
      inventory_bytes: Buffer;
      inventory_sha256: Buffer;
    },
    rawMs,
    decodeMs: decodeMs.reduce((a, b) => a + b, 0),
    decodeScope:
      'bytea parser callbacks only; excludes protocol row copying and server-side text conversion',
  };
};

const observe = async <T>(
  fn: () => Promise<T>
): Promise<[T, Record<string, unknown>]> => {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const gc: { kind: number; durationMs: number }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const item of list.getEntries())
      gc.push({
        kind: (item as unknown as { kind: number }).kind,
        durationMs: item.duration,
      });
  });
  const scope = memory.scope();
  const sampler = setInterval(() => scope.sample(), 10);
  observer.observe({ entryTypes: ['gc'] });
  loop.enable();
  let result: T;
  try {
    result = await fn();
    // Let the histogram's pending timer observe a preceding synchronous
    // verification stall before disabling it.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  } finally {
    clearInterval(sampler);
    loop.disable();
    observer.disconnect();
  }
  return [
    result!,
    {
      memory: scope.result(),
      eventLoopDelayMs: {
        mean: Number.isFinite(loop.mean) ? loop.mean / 1e6 : null,
        max: loop.max / 1e6,
      },
      gc: {
        count: gc.length,
        totalDurationMs: gc.reduce((n, x) => n + x.durationMs, 0),
        events: gc,
      },
      limitation:
        '10 ms sampling and stage-boundary snapshots can miss synchronous transient peaks; GC callbacks may be delayed',
    },
  ];
};

jest.setTimeout(20 * 60 * 1000);

it('measures guarded synthetic text/binary reads and INSERT attribution', async () => {
  // This gate is repeated before the first driver connection, including direct Jest execution.
  const config = diagnostic.preflight({
    authorization: process.env.CHILDBEX_F33C1_DIAG_AUTH,
    scratchAuth: process.env.CHILDBEX_TEST_SCRATCH_AUTH,
    capacityAuth: process.env.CHILDBEX_F33C1_CAPACITY_AUTH,
    databaseUrl: process.env.TEST_DATABASE_URL,
    capacityEvidencePath: process.env.CHILDBEX_F33C1_CAPACITY_EVIDENCE,
    capacityEvidenceSha256: process.env.CHILDBEX_F33C1_CAPACITY_SHA256,
  });
  const measurementDeadlineMs = Number(
    process.env.CHILDBEX_F33C1_MEASUREMENT_DEADLINE_MS
  );
  const finalDeadlineMs = Number(process.env.CHILDBEX_F33C1_FINAL_DEADLINE_MS);
  if (
    !Number.isSafeInteger(measurementDeadlineMs) ||
    !Number.isSafeInteger(finalDeadlineMs) ||
    measurementDeadlineMs <= Date.now() ||
    finalDeadlineMs - measurementDeadlineMs < safety.LIMITS.cleanupMs
  )
    throw Error('Invalid diagnostic measurement and cleanup deadlines');

  let audit: Sequelize | undefined;
  let worker: Sequelize | undefined;
  let scratch: LegacyScratch | undefined;
  let schema: string | undefined;
  let globalWalStart = '';
  const clients: Client[] = [];
  const cleanupErrors: string[] = [];
  let primaryError: Error | undefined;
  const report: Record<string, any> = {
    phase: 'F.3.3C.1',
    mode: 'diagnostic',
    baseline: '5164f79b4711fcddcc46a08c3cf4c58050dfcd1e',
    seed: fixture.SEED,
    representation: 'compact-v2',
    maxImages: fixture.MAX_IMAGES,
    candidateBytes: fixture.CANDIDATE_BYTES,
    budgetsMiB: config.budgetsMiB,
    capacityEvidence: config.evidence,
    node: process.version,
    pgClientVersion: require('pg/package.json').version,
    sequelizeVersion: require('sequelize/package.json').version,
    postgresVersion: '17.4 (guard verified)',
    platform: process.platform,
    kernel: os.release(),
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model,
    localTempFilesystem: (() => {
      const x = statfsSync(os.tmpdir());
      return { type: x.type, blockSize: x.bsize, availableBlocks: x.bavail };
    })(),
    method:
      'five INSERT and five single text observations; three eight-read text waves planned; binary skipped when installed driver is lossy; diagnostic only, no p95 or p99 acceptance',
    startedAt: new Date().toISOString(),
  };
  report.binaryCapability = codec.binaryRowCapability();
  if (report.binaryCapability.supported)
    throw Error(
      'Installed binary capability changed; review diagnostic method before execution'
    );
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
      diskBytes = rows.reduce((n, row) => n + Number(row.bytes), 0);
    }
    return {
      walBytes: Number(delta.bytes),
      diskBytes,
      rssBytes: process.memoryUsage().rss,
      availableMemoryBytes: os.freemem(),
    };
  };
  const checkpoint = async (unit: 'setup' | 'single' | 'wave' | 'cleanup') => {
    const check = safety.snapshotCheck(
      await resourceSnapshot(),
      { ...config.budgetsMiB, measurementDeadlineMs },
      unit
    );
    report.lastResourceCheck = check;
    return check;
  };
  const openClient = async () => {
    const client: Client = new pg.Client({
      connectionString: config.url,
      connectionTimeoutMillis: 5000,
      options: `-c search_path=${schema} -c statement_timeout=15000 -c lock_timeout=2000`,
      application_name: schema,
    });
    clients.push(client); // retain even if connection or identity verification fails
    await client.connect();
    const result = await client.query(auditSql);
    const row = result.rows[0];
    if (
      result.rows.length !== 1 ||
      row.version !== '17.4' ||
      row.path !== schema ||
      target.checkConnection(
        { database: row.db, address: row.host, port: row.port },
        config.gateway
      ).length
    )
      throw Error('Unsafe diagnostic pg connection');
    return client;
  };
  const readSql = () =>
    `SELECT inventory_bytes,inventory_sha256 FROM "${schema}"."inventory_fixture" WHERE id=$1`;
  const insertSql = () =>
    `INSERT INTO "${schema}"."inventory_fixture" VALUES ($1,$2,$3,'PREPARED',1,$4,$5)`;
  const bind = (s: Sample) => [
    s.value.operationId,
    s.value.uploadId,
    s.value.generation,
    s.bytes,
    Buffer.from(s.sha256, 'hex'),
  ];
  const checkRead = (
    row: { inventory_bytes: Buffer; inventory_sha256: Buffer },
    s: Sample,
    seed: string
  ) => {
    if (
      !Buffer.isBuffer(row.inventory_bytes) ||
      !row.inventory_bytes.equals(s.bytes) ||
      !Buffer.isBuffer(row.inventory_sha256) ||
      !row.inventory_sha256.equals(Buffer.from(s.sha256, 'hex')) ||
      digest(row.inventory_bytes) !== s.sha256
    )
      throw Error('Inventory bytes or digest differ across result formats');
    return verification.verify({
      bytes: row.inventory_bytes,
      storedDigest: row.inventory_sha256,
      expectedDigest: s.sha256,
      representation: 'compact',
      expected: expected(seed),
    });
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
        query(sql: string): Promise<{ rows: Record<string, any>[] }>;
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
          throw Error('Unsafe diagnostic audit connection');
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
    });
    report.preCatalog = await catalogSnapshot();
    if (
      report.preCatalog.operationSchemas !== 0 ||
      report.preCatalog.operationSessions !== 0
    )
      throw Error('Pre-existing Issue 101 scratch operation');
    globalWalStart = (
      await audit.query<{ lsn: string }>(
        'SELECT pg_catalog.pg_current_wal_lsn()::text AS lsn',
        { type: QueryTypes.SELECT }
      )
    )[0].lsn;
    await checkpoint('setup');
    scratch = await openLegacyScratch(config.url, 'f33c1_diag', {
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 15000,
      lockTimeoutMillis: 2000,
    });
    schema = scratch.schema;
    if (!/^issue101_e3d_f33c1_diag_[0-9a-f]{16}$/.test(schema))
      throw Error('Unexpected diagnostic scratch schema');
    const [owned] = await audit.query<{ oid: number; owner: number }>(
      `SELECT oid::int AS oid,nspowner::int AS owner FROM pg_catalog.pg_namespace
       WHERE nspname=$1 AND nspowner=current_user::regrole`,
      { bind: [schema], type: QueryTypes.SELECT }
    );
    if (!owned) throw Error('Diagnostic schema identity not verified');
    report.schemaEvidence = {
      name: schema,
      oid: owned.oid,
      owner: owned.owner,
    };
    process.stdout.write(
      `F33C1_OPERATION_EVIDENCE ${JSON.stringify(report.schemaEvidence)}\n`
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
    await checkpoint('setup');
    const sample: Sample = await bounded.generate(
      {
        count: fixture.MAX_IMAGES,
        shape: 'mixed',
        entropy: 'incompressible',
        representation: 'compact',
      },
      { memoryMiB: config.budgetsMiB.memoryMiB }
    );
    if (
      sample.bytes.length !== 25570692 ||
      sample.bytes.length > fixture.CANDIDATE_BYTES ||
      sample.sha256 !== digest(sample.bytes)
    )
      throw Error('Diagnostic fixture identity or candidate bound mismatch');
    report.fixture = {
      bytes: sample.bytes.length,
      sha256: sample.sha256,
      childPeakRssMiB: (sample as any).childPeakRssMiB,
      childMemory: (sample as any).childMemory,
      parentGenerationMemory: (sample as any).parentMemory,
    };
    // DB-free protocol serialization estimate, excluded from INSERT wall time.
    report.protocolEncodingMs = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const message = protocol.serialize.bind({
        values: bind(sample),
        valueMapper: pg.utils.prepareValue,
      });
      report.protocolEncodingMs.push(performance.now() - start);
      if (!Buffer.isBuffer(message) || message.length < sample.bytes.length)
        throw Error('Invalid binary parameter serialization');
    }
    report.inserts = [];
    for (let i = 0; i < 5; i++) {
      await checkpoint('single');
      const [result, observation] = await observe(async () => {
        const before = nowMemory();
        const [, wallMs] = await timed(() =>
          worker!.query(insertSql(), { bind: bind(sample) })
        );
        return { wallMs, before, after: nowMemory() };
      });
      report.inserts.push({ ...result, observation });
      await checkpoint('single');
      await worker.query(`TRUNCATE TABLE ${q}`);
    }
    // EXPLAIN ANALYZE executes a sixth real INSERT. It is not a read-only plan.
    await checkpoint('single');
    const [planRows, explainWallMs] = await timed(() =>
      worker!.query<any>(
        `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) ${insertSql()}`,
        { bind: bind(sample), type: QueryTypes.SELECT }
      )
    );
    const plan = planRows[0]?.['QUERY PLAN']?.[0];
    if (!plan || !Number.isFinite(plan['Execution Time']))
      throw Error('Server EXPLAIN timing missing');
    report.explainInsert = {
      actualWrite: true,
      measuredCount: 1,
      executionMs: plan['Execution Time'],
      planningMs: plan['Planning Time'],
      clientWallMs: explainWallMs,
      wal: plan.Plan
        ? {
            records: plan.Plan['WAL Records'] ?? null,
            fullPageImages: plan.Plan['WAL FPI'] ?? null,
            bytes: plan.Plan['WAL Bytes'] ?? null,
          }
        : null,
      limitation:
        'EXPLAIN ANALYZE adds instrumentation and differs from normal INSERT; execution excludes commit; no reliable commit/transport residual',
    };
    await checkpoint('single');
    await worker.query(`TRUNCATE TABLE ${q}`);

    await checkpoint('single');
    await worker.query(insertSql(), { bind: bind(sample) }); // read fixture, separately accounted write
    const referenceRows = await worker.query<{
      inventory_bytes: Buffer;
      inventory_sha256: Buffer;
    }>(readSql(), {
      bind: [sample.value.operationId],
      type: QueryTypes.SELECT,
    });
    if (referenceRows.length !== 1)
      throw Error('Sequelize text reference row missing');
    checkRead(referenceRows[0], sample, fixture.SEED);
    report.sequelizeTextReference = {
      verified: true,
      sha256: sample.sha256,
      note: 'Unmeasured equivalence reference; timed text path uses direct pg on the same installed driver',
    };
    const first = await openClient();
    // Check non-UTF-8 bytea via the same negotiated parser before large reads.
    const probe = Buffer.from([0, 0x80, 0xff, 0xfe, 0x5c]);
    const probeSql = `SELECT decode($1::text,'hex') AS inventory_bytes,
      decode($1::text,'hex') AS inventory_sha256`;
    for (const binary of [false]) {
      const result = await first.query({
        text: probeSql,
        values: [probe.toString('hex')],
        binary,
        types: {
          getTypeParser: (oid: number, format: string) =>
            oid === 17 && format === 'binary'
              ? (value: Buffer) => value
              : pg.types.getTypeParser(oid, format),
        },
      });
      if (
        result.fields.some(
          (f: { format: string }) => f.format !== (binary ? 'binary' : 'text')
        ) ||
        !Buffer.isBuffer(result.rows[0].inventory_bytes) ||
        !result.rows[0].inventory_bytes.equals(probe)
      )
        throw Error('Non-UTF-8 bytea probe failed');
    }
    report.singles = { text: [], binary: [] };
    for (const format of ['text']) {
      // text warm-up; binary is unsafe in this driver
      const retrieved = await queryInventory(
        first,
        readSql(),
        sample.value.operationId,
        format === 'binary'
      );
      checkRead(retrieved.row, sample, fixture.SEED);
    }
    const singleOrder = ['text', 'text', 'text', 'text', 'text'];
    for (const format of singleOrder) {
      await checkpoint('single');
      const [result, observation] = await observe(async () => {
        const before = nowMemory();
        const start = performance.now();
        const retrieved = await queryInventory(
          first,
          readSql(),
          sample.value.operationId,
          format === 'binary'
        );
        const verifyStart = performance.now();
        const cpuStart = process.cpuUsage();
        const verified = checkRead(retrieved.row, sample, fixture.SEED);
        const cpu = process.cpuUsage(cpuStart);
        return {
          rawMs: retrieved.rawMs,
          decodeMs: retrieved.decodeMs,
          verificationMs: performance.now() - verifyStart,
          verificationCpuMs: (cpu.user + cpu.system) / 1000,
          completeMs: performance.now() - start,
          verifiedResult: {
            count: verified.count,
            newCount: verified.newCount,
            borrowedCount: verified.borrowedCount,
            manifestSha256: verified.manifestSha256,
            planSha256: verified.planSha256,
            projectedSeries: verified.projectedSeries,
          },
          phaseMs: verified.phaseMs,
          phaseMemoryMiB: verified.phaseMemoryMiB,
          before,
          after: nowMemory(),
          sha256: verified.sha256,
          decodeScope: retrieved.decodeScope,
        };
      });
      report.singles[format].push({ ...result, observation });
    }
    report.integrity = {
      status: 'PASS',
      nonUtf8ProbeHex: probe.toString('hex'),
      binaryStatus: 'UNSUPPORTED_INSTALLED_DRIVER',
      singleText: 5,
      singleBinary: 0,
      verifiedSha256: sample.sha256,
      checks:
        'byte equality, stored/expected digest, canonical parse, complete reconstruction, identity/ownership and Phase D projection',
    };

    await checkpoint('setup');
    await worker.query(`TRUNCATE TABLE ${q}`);
    const imports: { sample: Sample; seed: string }[] = [];
    for (let i = 0; i < 8; i++) {
      await checkpoint('wave');
      const seed = `${fixture.SEED}-worker-${i}`;
      const x: Sample = await bounded.generate(
        {
          count: fixture.MAX_IMAGES,
          shape: 'mixed',
          entropy: 'incompressible',
          representation: 'compact',
          seed,
        },
        { memoryMiB: config.budgetsMiB.memoryMiB }
      );
      // BORROWED device/inode decimal fields are seed-derived and may change
      // serialized length. Require the same envelope and an exact own digest.
      if (
        x.bytes.length > fixture.CANDIDATE_BYTES ||
        x.bytes.length > 128 * MiB ||
        x.sha256 !== digest(x.bytes)
      )
        throw Error('Concurrent fixture identity or bound mismatch');
      imports.push({ sample: x, seed });
    }
    await checkpoint('wave');
    const inserted = await Promise.allSettled(
      imports.map(({ sample: x }) =>
        worker!.query(insertSql(), { bind: bind(x) })
      )
    );
    const failedInsert = inserted.find((x) => x.status === 'rejected');
    if (failedInsert) throw (failedInsert as PromiseRejectedResult).reason;
    await worker.close();
    worker = undefined;
    while (clients.length < 8) {
      await checkpoint('wave');
      await openClient();
    }
    report.concurrent = {
      text: [],
      binary: [],
      imports: 8,
      fixtures: imports.map(({ sample: x, seed }) => ({
        seed,
        bytes: x.bytes.length,
        sha256: x.sha256,
      })),
    };
    const waveOrder = ['text', 'text', 'text'];
    for (const format of waveOrder) {
      await checkpoint('wave');
      const [wave, observation] = await observe(async () => {
        const start = performance.now();
        const results = await Promise.allSettled(
          imports.map(async ({ sample: x, seed }, index) => {
            const begin = performance.now();
            const retrieved = await queryInventory(
              clients[index],
              readSql(),
              x.value.operationId,
              format === 'binary'
            );
            const verifyStart = performance.now();
            const cpuStart = process.cpuUsage();
            const verified = checkRead(retrieved.row, x, seed);
            const cpu = process.cpuUsage(cpuStart);
            return {
              rawMs: retrieved.rawMs,
              decodeMs: retrieved.decodeMs,
              verificationMs: performance.now() - verifyStart,
              verificationCpuMs: (cpu.user + cpu.system) / 1000,
              completeMs: performance.now() - begin,
              verifiedResult: {
                count: verified.count,
                newCount: verified.newCount,
                borrowedCount: verified.borrowedCount,
                manifestSha256: verified.manifestSha256,
                planSha256: verified.planSha256,
                projectedSeries: verified.projectedSeries,
              },
              phaseMs: verified.phaseMs,
              sha256: verified.sha256,
            };
          })
        );
        const failure = results.find((x) => x.status === 'rejected');
        if (failure) throw (failure as PromiseRejectedResult).reason;
        return {
          wallMs: performance.now() - start,
          reads: results.map((x) => (x as PromiseFulfilledResult<any>).value),
        };
      });
      report.concurrent[format].push({ ...wave, observation });
    }
    report.integrity.concurrentText = 24;
    report.integrity.concurrentBinary = 0;
    report.memory = {
      sampledProcessMaxRssMiB: process.resourceUsage().maxRSS / 1024,
      current: nowMemory(),
      limitation:
        'Process high-water is lifetime-wide; stage snapshots and 10 ms sampling cannot prove a hard cap or retained memory',
    };
    report.measurementsCompleted = true;
  } catch (error) {
    primaryError = error as Error;
    report.abortReason = primaryError.message;
  } finally {
    if (audit && globalWalStart) {
      try {
        await checkpoint('cleanup');
      } catch (error) {
        report.safetyError = `cleanup admission: ${(error as Error).message}`;
      }
    }
    for (const client of clients) {
      try {
        await client.end();
      } catch (error) {
        cleanupErrors.push(`pg client close: ${(error as Error).message}`);
      }
    }
    try {
      await worker?.close();
    } catch (error) {
      cleanupErrors.push(`worker close: ${(error as Error).message}`);
    }
    if (scratch && !cleanupErrors.length) {
      try {
        await scratch.close();
      } catch (error) {
        cleanupErrors.push(`scratch cleanup: ${(error as Error).message}`);
      }
    }
    if (audit) {
      try {
        report.postCatalog = await catalogSnapshot();
        if (
          !report.preCatalog ||
          report.preCatalog.sha256 !== report.postCatalog.sha256 ||
          report.postCatalog.operationSchemas !== 0 ||
          report.postCatalog.operationSessions !== 0
        )
          cleanupErrors.push(
            'Public catalog identity or operation cleanup mismatch'
          );
        if (globalWalStart) {
          const used = await resourceSnapshot();
          report.walAccounting = {
            globalConsumedBytes: used.walBytes,
            remainingBudgetBytes:
              config.budgetsMiB.walMiB * MiB - used.walBytes,
            note: 'Server-global WAL, including EXPLAIN ANALYZE actual write and cleanup; not attributable WAL or retained disk occupancy',
          };
          if (used.walBytes > config.budgetsMiB.walMiB * MiB)
            report.safetyError =
              'Final cumulative WAL exceeded diagnostic budget';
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
        ? 'MEASURED_PARTIAL_DIAGNOSTIC'
        : 'ABORTED';
    report.outcomes = {
      measurement:
        report.measurementsCompleted && !report.abortReason ? 'PASS' : 'FAIL',
      safety:
        Number.isFinite(report.walAccounting?.globalConsumedBytes) &&
        report.walAccounting.globalConsumedBytes <=
          config.budgetsMiB.walMiB * MiB &&
        !report.safetyError
          ? 'PASS'
          : 'FAIL',
      cleanup:
        report.cleanup.status === 'CLEAN' &&
        report.preCatalog?.sha256 === report.postCatalog?.sha256 &&
        report.postCatalog?.operationSchemas === 0 &&
        report.postCatalog?.operationSessions === 0
          ? 'PASS'
          : 'FAIL',
    };
    report.completedAt = new Date().toISOString();
    process.stdout.write(`F33C1_DIAGNOSTIC_REPORT ${JSON.stringify(report)}\n`);
  }
  if (primaryError || cleanupErrors.length || report.safetyError)
    throw new AggregateError(
      [
        primaryError,
        ...cleanupErrors.map((x) => Error(x)),
        report.safetyError && Error(String(report.safetyError)),
      ].filter(Boolean),
      'Diagnostic measurement or cleanup failed; retain exact operation evidence'
    );
});
