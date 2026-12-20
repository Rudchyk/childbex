/**
 * Issue #81 Phase 81.2b: annotation persistence against real PostgreSQL.
 *
 * Runs ONLY through scripts/issue81-postgres-runner.js (CHILDBEX_81_DISPOSABLE=1),
 * which verifies the owner-authorized database `childbex_81_disposable` on
 * 127.0.0.1:5432, runs as the unprivileged role `childbex_81_tester`, removes
 * every redirecting variable (.env.local is not loaded) and guards every
 * connection of this file. This file checks the same identity again before
 * any SQL, creates fresh scratch schemas `issue81_<16 hex>`, migrates them
 * from zero, and drops exactly those schemas afterwards. Synthetic data only
 * (SYNTHETIC patient, test UID root 2.25). Every refused operation is
 * checked to leave the database unchanged.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { QueryTypes, Sequelize, type Transaction } from 'sequelize';

jest.mock('../logger.service', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), fatal: jest.fn() },
}));

const optIn = process.env.CHILDBEX_81_DISPOSABLE === '1';
if (optIn && process.env.CHILDBEX_81_RUNNER !== 'verified')
  throw new Error('Issue #81 PostgreSQL tests run only through scripts/issue81-postgres-runner.js.');
const suite = optIn ? describe : describe.skip;
if (!optIn) console.info('Skipping Issue #81 PostgreSQL test: opt-in is unset.');
jest.setTimeout(180_000);

const TRUSTED_CLIENT = 'childbex-synthetic';
const id = (n: number) => `81818181-8181-4181-8181-${n.toString().padStart(12, '0')}`;
const A = id(1); // project A
const B = id(2); // project B (shares SERIES with A)
const ARCHIVED = id(3); // project archived and restored by the tests
const PATIENT = id(11);
const STUDY = id(21);
const SERIES = id(31); // in A, B and ARCHIVED
const ONLY_A = id(32);
const I1 = id(41);
const I2 = id(42);
const I_NOSHA = id(43);
const I_MULTI = id(44);
const I_BROKEN = id(45);
const I_ONLY_A = id(46);
const I_LATE = id(47); // loses its stored hash after an annotation exists
const I_SWAP = id(48); // its file is replaced after an annotation exists
const SHA = (c: string) => c.repeat(64);
const FP = `v1:${'c'.repeat(64)}`;
const CLASS = '1.2.840.10008.5.1.4.1.1.7';
const sop = (n: number) => `2.25.8181${n}`;
const SCRATCH = /^issue81_[0-9a-f]{16}$/;
const ANNOTATION_MIGRATION = '202612140000-project-image-annotations';

const pgError = (error: unknown) => {
  const e = error as { parent?: { code?: string; constraint?: string }; original?: { code?: string; constraint?: string } };
  return e.parent ?? e.original ?? (error as { code?: string; constraint?: string });
};

/** The SQLSTATE of an error, also through Umzug's MigrationError cause chain. */
const sqlState = (error: unknown): string | undefined => {
  let e = error as { cause?: unknown; parent?: { code?: string }; original?: { code?: string }; code?: string } | undefined;
  for (let depth = 0; e && depth < 5; depth += 1) {
    const code = e.parent?.code ?? e.original?.code ?? (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : undefined);
    if (code) return code;
    e = e.cause as typeof e;
  }
  return undefined;
};

// Untyped catalog and SQL result rows, inspected field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rows = Record<string, any>[];
const select = (s: Sequelize, sql: string, replacements: Record<string, unknown> = {}, transaction?: Transaction) =>
  s.query<Record<string, unknown>>(sql, { replacements, type: QueryTypes.SELECT, transaction }) as Promise<Rows>;

/** The synthetic clinical fixture every scratch schema gets. */
const seed = async (s: Sequelize) => {
  const q = (sql: string, replacements: Record<string, unknown> = {}) => s.query(sql, { replacements });
  await q(
    `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
     VALUES (:id, 'SYNTHETIC^PHANTOM', 'synthetic-81', 'synthetic', 'Synthetic', now(), now())`,
    { id: PATIENT }
  );
  await q(
    `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
     VALUES (:id, :patient, '2.25.81990', now(), now())`,
    { id: STUDY, patient: PATIENT }
  );
  for (const [series, uid] of [[SERIES, '2.25.81991'], [ONLY_A, '2.25.81992']])
    await q(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", modality, "createdAt", "updatedAt")
       VALUES (:series, :study, :uid, 'CR', now(), now())`,
      { series, study: STUDY, uid }
    );
  const images: [string, string, number, string | null, number, boolean][] = [
    [I1, SERIES, 1, SHA('1'), 1, false],
    [I2, SERIES, 2, SHA('2'), 1, false],
    [I_NOSHA, SERIES, 3, null, 1, false],
    [I_MULTI, SERIES, 4, SHA('4'), 2, false],
    [I_BROKEN, SERIES, 5, SHA('5'), 1, true],
    [I_ONLY_A, ONLY_A, 6, SHA('6'), 1, false],
    [I_LATE, SERIES, 7, SHA('8'), 1, false],
    [I_SWAP, SERIES, 9, SHA('9'), 1, false],
  ];
  for (const [image, series, n, sha, frames, broken] of images)
    await q(
      `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status, "instanceNumber",
         "imageOrientationPatient", "imagePositionPatient", "numberOfFrames", "sopInstanceUid",
         "sopClassUid", "studyInstanceUid", "fileSha256", rows, columns, "pixelSpacing",
         "createdAt", "updatedAt")
       VALUES (:image, :source, :series, :broken, 'not_reviewed', :n,
         ARRAY[1,0,0,0,1,0]::double precision[], ARRAY[0,0,0]::double precision[], :frames,
         :sop, :cls, '2.25.81990', :sha, 256, 256, ARRAY[0.7,0.7]::double precision[], now(), now())`,
      { image, source: `/uploads/synthetic/${image}.dcm`, series, broken, n, frames, sop: sop(n), cls: CLASS, sha }
    );
  for (const project of [A, B, ARCHIVED])
    await q(
      `INSERT INTO research_projects (id, slug, name, status, "createdAt", "updatedAt")
       VALUES (:project, :slug, :slug, 'ACTIVE', now(), now())`,
      { project, slug: `synthetic-81-${project.slice(-2)}` }
    );
  for (const [project, series] of [[A, SERIES], [A, ONLY_A], [B, SERIES], [ARCHIVED, SERIES]])
    await q(
      `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
       VALUES (:project, :series, 'synthetic', 'Synthetic', now(), 'initial')`,
      { project, series }
    );
};

const rep = (n = 1, patch: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  kind: 'ruler',
  image: { sopInstanceUid: sop(n), sopClassUid: CLASS, frame: null },
  geometry: { points: [[10.5, 20.25], [100, 120.75]] },
  label: { expression: '{length}\nsynthetic note', position: [110, 130] },
  style: { colour: '#ffff80' },
  ...patch,
});

/** A row plus its 'created' ledger step, by direct SQL (run both in one transaction). */
const insertAnnotationSql = (
  annotation: string,
  opts: { image?: string; n?: number; sha?: string; project?: string; series?: string } = {}
) => {
  const { image = I1, n = 1, sha = SHA('1'), project = A, series = SERIES } = opts;
  return [
    `INSERT INTO project_image_annotations (id, "projectId", "seriesId", "patientImageId", "ownerId",
       "imageSha256", revision, "schemaVersion", kind, representation, "imageFingerprint", "createdAt", "updatedAt")
     VALUES ('${annotation}', '${project}', '${series}', '${image}', 'sub-r1', '${sha}', 1, 1, 'ruler',
       '${JSON.stringify(rep(n))}'::jsonb, '${FP}', now(), now())`,
    `INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId", "projectId",
       "seriesId", "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted", "requestHash",
       "responseStatus", "createdAt")
     VALUES ('${annotation}', '${randomUUID()}', 'sub-r1', '${project}', '${series}', 'sub-r1', 'created', 0, 1, false,
       '${'e'.repeat(64)}', 201, now())`,
  ];
};

/** One ledger row by direct SQL (a well-formed row; the history may still be wrong). */
const ledgerStepSql = (
  annotation: string,
  action: string,
  before: number,
  after: number,
  deleted: boolean,
  opts: { project?: string; series?: string; status?: number } = {}
) => {
  const { project = A, series = SERIES, status = action === 'created' ? 201 : 200 } = opts;
  return `INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId", "projectId",
       "seriesId", "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted", "requestHash",
       "responseStatus", "createdAt")
     VALUES ('${annotation}', '${randomUUID()}', 'sub-r1', '${project}', '${series}', 'sub-r1', '${action}', ${before},
       ${after}, ${deleted}, '${'e'.repeat(64)}', ${status}, now())`;
};

/**
 * TEST FIXTURE ONLY (81.2c, F12). A purge needs the role
 * childbex_annotation_purger, which this environment does not have (creating
 * it is a cluster-level change outside the authorization), so every real purge
 * fails closed here. To test what must hold *after* a purge, the test acts as
 * the tables' owner and switches the purge checks off for one transaction:
 * the owner bypass that REPORT-81.2c §F12 documents (only role separation can
 * remove it). No application path does this. `extra` statements run in the
 * same transaction, before the checks are switched on again.
 * Works on the 792160f schema too (baseline run): it then has no
 * authorization table and no authorization column.
 */
const purgeChecksOff = `DO $$ BEGIN
  ALTER TABLE project_image_annotations DISABLE TRIGGER project_image_annotations_update_guard;
  ALTER TABLE project_image_annotation_mutations DISABLE TRIGGER project_image_annotation_mutations_scope;
  IF to_regclass('project_image_annotation_purge_authorizations') IS NOT NULL THEN
    ALTER TABLE project_image_annotation_purge_authorizations DISABLE TRIGGER project_image_annotation_purge_authorizations_guard;
  END IF;
END $$`;
// Deferred checks fire first (a table with pending trigger events cannot be altered).
const purgeChecksOn = `SET CONSTRAINTS ALL IMMEDIATE; ${purgeChecksOff.replace(/DISABLE TRIGGER/g, 'ENABLE TRIGGER')}`;
const purgeEvidenceSql = (annotation: string, reference = 'SYNTHETIC-PURGE-81', approver = 'Synthetic Approver') =>
  `DO $$ BEGIN
    IF to_regclass('project_image_annotation_purge_authorizations') IS NOT NULL THEN
      INSERT INTO project_image_annotation_purge_authorizations ("annotationId", reference, approver)
      VALUES ('${annotation}', '${reference}', '${approver}');
    END IF;
  END $$`;
const purgeLedgerSql = (annotation: string, revision: number) =>
  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
               AND table_name = 'project_image_annotation_mutations' AND column_name = 'purgeAuthorizationId') THEN
      EXECUTE format($q$INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId",
        "projectId", "seriesId", "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted",
        "requestHash", "responseStatus", "createdAt", "purgeAuthorizationId")
        SELECT a.id, NULL, a."ownerId", a."projectId", a."seriesId", 'system:purge:SYNTHETIC-TEST', 'purged',
          %1$s, %1$s, true, NULL, 200, now(), p.id
        FROM project_image_annotations a JOIN project_image_annotation_purge_authorizations p ON p."annotationId" = a.id
        WHERE a.id = %2$L$q$, ${revision}, '${annotation}');
    ELSE
      INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId", "projectId", "seriesId",
        "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted", "requestHash", "responseStatus", "createdAt")
      SELECT id, NULL, "ownerId", "projectId", "seriesId", 'system:purge:SYNTHETIC-TEST', 'purged',
        ${revision}, ${revision}, true, NULL, 200, now()
      FROM project_image_annotations WHERE id = '${annotation}';
    END IF;
  END $$`;
const purgeRowSql = (annotation: string) =>
  `UPDATE project_image_annotations SET purged = true, "purgedAt" = now(), representation = NULL, "updatedAt" = now()
   WHERE id = '${annotation}'`;
/** The owner-fixture purge of a tombstone at `revision` (row, evidence, ledger). */
const fixturePurgeSql = (annotation: string, revision: number, ledgerRevision = revision) => [
  purgeChecksOff,
  purgeEvidenceSql(annotation),
  purgeRowSql(annotation),
  purgeLedgerSql(annotation, ledgerRevision),
  purgeChecksOn,
];

/** Every object of the current schema, for exact before/after comparisons. */
const catalog = async (s: Sequelize) => ({
  relations: await select(
    s,
    `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() ORDER BY 1`
  ),
  columns: await select(
    s,
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = current_schema() ORDER BY 1, 2`
  ),
  constraints: await select(
    s,
    `SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(c.oid) AS def
     FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = current_schema() ORDER BY 1, 2`
  ),
  indexes: await select(s, 'SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY 1, 2'),
  triggers: await select(
    s,
    `SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid) AS def
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() AND NOT t.tgisinternal ORDER BY 1, 2`
  ),
  functions: await select(
    s,
    `SELECT p.oid::regprocedure::text AS signature, md5(pg_get_functiondef(p.oid)) AS definition
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = current_schema() ORDER BY 1`
  ),
  enums: await select(
    s,
    `SELECT t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder)::text AS labels
     FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = current_schema() GROUP BY 1 ORDER BY 1`
  ),
});

suite('Issue #81 annotations (authorized disposable PostgreSQL only)', () => {
  let admin: Sequelize;
  let db: Sequelize;
  const scratchSchemas: string[] = [];
  const extraConnections: Sequelize[] = [];
  const servers: Server[] = [];
  let origin: string;
  let legacyOrigin: string;
  /** scripts/issue81-postgres-guard.js (the runner's guard, plain CommonJS). */
  let guard: {
    DATABASE: string;
    HOST: string;
    PORT: number;
    checkTarget(target: Record<string, unknown>): string[];
    checkServerIdentity(identity: Record<string, unknown>): string[];
  };
  let migrator: typeof import('../../db/migrator');
  let REVIEW_FREEZE_LOCK_KEY: number;

  const connection = (schema?: string) =>
    new Sequelize(guard.DATABASE, process.env.DB_USER as string, process.env.DB_PASS as string, {
      host: guard.HOST,
      port: guard.PORT,
      dialect: 'postgres',
      logging: false,
      ...(schema ? { searchPath: schema, dialectOptions: { prependSearchPath: true } } : {}),
    });

  /** A fresh, empty scratch schema with its own connection (migrations_meta only). */
  const scratch = async () => {
    const name = `issue81_${randomBytes(8).toString('hex')}`;
    await admin.query(`CREATE SCHEMA "${name}"`);
    scratchSchemas.push(name);
    const s = connection(name);
    extraConnections.push(s);
    const [schema] = await select(s, 'SELECT current_schema() AS name');
    if (schema.name !== name) throw new Error('Scratch schema isolation failed.');
    // Umzug's storage model checks its table before running the first migration.
    await s.query('CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)');
    return { name, s };
  };

  beforeAll(async () => {
    guard = require('../../../../../scripts/issue81-postgres-guard');
    // The runner set exactly these; anything else is refused before any SQL.
    const targetProblems = guard.checkTarget({
      host: process.env.DB_HOST,
      port: guard.PORT,
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
    });
    if (targetProblems.length || !process.env.DB_PASS || process.env.TEST_DATABASE_URL)
      throw new Error(`Issue #81 test target refused: ${targetProblems.join(' ')}`);
    admin = connection();
    const [identity] = await select(
      admin,
      `SELECT current_database() AS database, host(inet_server_addr()) AS address,
              inet_server_port() AS port, current_user AS "user",
              current_setting('server_version') AS version,
              r.rolsuper AS superuser, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
              r.rolbypassrls AS bypassrls,
              ARRAY(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                    WHERE m.member = r.oid) AS "memberOf",
              pg_get_userbyid(d.datdba) AS owner, shobj_description(d.oid, 'pg_database') AS marker
       FROM pg_roles r, pg_database d
       WHERE r.rolname = current_user AND d.datname = current_database()`
    );
    const identityProblems = guard.checkServerIdentity(identity);
    if (identityProblems.length) throw new Error(`Issue #81 database identity refused: ${identityProblems.join(' ')}`);

    const main = `issue81_${randomBytes(8).toString('hex')}`;
    await admin.query(`CREATE SCHEMA "${main}"`);
    scratchSchemas.push(main);
    process.env.KEYCLOAK_CLIENT = TRUSTED_CLIENT;
    ({ sequelize: db } = require('../../db/sequelize'));
    const options = Reflect.get(db, 'options') as { searchPath?: string; dialectOptions?: Record<string, unknown> };
    options.searchPath = main;
    options.dialectOptions = { ...options.dialectOptions, prependSearchPath: true };
    const [schema] = await select(db, 'SELECT current_schema() AS name');
    if (schema.name !== main) throw new Error('Scratch schema isolation failed.');
    await db.query('CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)');
    migrator = require('../../db/migrator');
    await migrator.migrateUp(db);
    ({ REVIEW_FREEZE_LOCK_KEY } = require('../review.service'));
    await seed(db);

    const fakeKeycloak = {
      protect: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
        const user = req.header('x-test-user');
        if (!user) return void res.status(401).end();
        (req as unknown as { kauth: unknown }).kauth = {
          grant: {
            access_token: {
              content: {
                sub: `sub-${user}`,
                realm_access: { roles: (req.header('x-test-roles') ?? 'doctor').split(',') },
                resource_access: {
                  dashboard: { roles: (req.header('x-test-dashboard') ?? '').split(',') },
                  [TRUSTED_CLIENT]: { roles: (req.header('x-test-client-roles') ?? '').split(',') },
                  untrusted: { roles: ['doctor', 'principle'] },
                },
              },
            },
          },
        };
        next();
      },
    };
    const { setupAPIRoutes } = require('../../api/v1/api');
    const listen = async (mode: 'PROJECT_SCOPED' | 'LEGACY') => {
      const app = express();
      setupAPIRoutes(app, fakeKeycloak as never, mode);
      const server = app.listen(0, '127.0.0.1');
      servers.push(server);
      await new Promise((resolve) => server.once('listening', resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    origin = await listen('PROJECT_SCOPED');
    legacyOrigin = await listen('LEGACY');
  });

  afterAll(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    for (const s of extraConnections) await s.close().catch(() => undefined);
    await db?.close();
    if (admin) {
      // Never wait forever behind a lock a failed test left (the runner also cleans up).
      await admin.query("SET lock_timeout = '20s'");
      for (const name of scratchSchemas) if (SCRATCH.test(name)) await admin.query(`DROP SCHEMA "${name}" CASCADE`);
      const left = await select(admin, 'SELECT nspname FROM pg_namespace WHERE nspname = ANY(ARRAY[:names]::text[])', {
        names: scratchSchemas.length ? scratchSchemas : [''],
      });
      expect(left).toEqual([]);
      await admin.close();
    }
  });

  // ---------------------------------------------------------------- helpers
  const body = (image = I1, n = 1, sha = SHA('1'), patch: Record<string, unknown> = {}) => ({
    patientImageId: image,
    imageSha256: sha,
    imageFingerprint: FP,
    representation: rep(n, patch),
  });
  const seriesPath = (project = A, series = SERIES, patient = PATIENT) =>
    `/projects/${project}/patients/${patient}/series/${series}/annotations`;
  const writePath = (annotation: string, project = A, series = SERIES, patient = PATIENT, study = STUDY) =>
    `/projects/${project}/patients/${patient}/studies/${study}/series/${series}/annotations/${annotation}`;
  type Opts = {
    user?: string | null;
    roles?: string;
    clientRoles?: string;
    dashboard?: string;
    project?: string;
    series?: string;
    patient?: string;
    study?: string;
    legacy?: boolean;
    raw?: string;
  };
  // Response bodies of every shape (success, error, replay) are asserted field by field.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Result = { status: number; text: string; json: any };
  const call = async (method: string, path: string, headers: Record<string, string>, json: unknown, o: Opts = {}): Promise<Result> => {
    const user = o.user === undefined ? 'r1' : o.user;
    const response = await fetch(`${o.legacy ? legacyOrigin : origin}/api/v1${path}`, {
      method,
      headers: {
        ...(user ? { 'x-test-user': user } : {}),
        ...(o.roles ? { 'x-test-roles': o.roles } : {}),
        ...(o.clientRoles ? { 'x-test-client-roles': o.clientRoles } : {}),
        ...(o.dashboard ? { 'x-test-dashboard': o.dashboard } : {}),
        ...(json === undefined && o.raw === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: o.raw ?? (json === undefined ? undefined : JSON.stringify(json)),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: response.status, text, json: parsed };
  };
  const put = (annotation: string, key: string, expected: number, json: unknown, o: Opts = {}) =>
    call(
      'PUT',
      writePath(annotation, o.project, o.series, o.patient, o.study),
      { 'idempotency-key': key, 'if-match': `"${expected}"` },
      json,
      o
    );
  const del = (annotation: string, key: string, expected: number, o: Opts = {}) =>
    call(
      'DELETE',
      writePath(annotation, o.project, o.series, o.patient, o.study),
      { 'idempotency-key': key, 'if-match': `"${expected}"` },
      undefined,
      o
    );
  const list = (o: Opts = {}) => call('GET', seriesPath(o.project, o.series, o.patient), {}, undefined, o);
  const admin81 = (action: 'archive' | 'restore', project: string) =>
    call('POST', `/projects/${project}/${action}`, {}, undefined, { roles: 'user', dashboard: 'admin' });
  const NOT_FOUND = JSON.stringify({ code: 'NOT_FOUND', message: 'Not found.' });

  const ledger = (annotation: string) =>
    select(db, 'SELECT * FROM project_image_annotation_mutations WHERE "annotationId" = :annotation ORDER BY id', { annotation });
  const row = async (annotation: string) =>
    (await select(db, 'SELECT * FROM project_image_annotations WHERE id = :annotation', { annotation }))[0];
  /** Everything a refused operation could have changed. */
  const state = async () =>
    JSON.stringify({
      annotations: await select(db, 'SELECT * FROM project_image_annotations ORDER BY id'),
      ledger: await select(db, 'SELECT * FROM project_image_annotation_mutations ORDER BY id'),
      images: await select(db, 'SELECT id, "fileSha256", "updatedAt" FROM patients_images ORDER BY id'),
      projects: await select(db, 'SELECT id, status, "updatedAt" FROM research_projects ORDER BY id'),
      freezes: await select(db, 'SELECT id, "unfrozenAt" FROM review_freezes ORDER BY id'),
      patients: await select(db, 'SELECT id, "deletedAt" FROM patients ORDER BY id'),
    });
  /** Runs `action` and asserts that the database is exactly as before. */
  const unchanged = async <T>(action: () => Promise<T>): Promise<T> => {
    const before = await state();
    const result = await action();
    expect(await state()).toBe(before);
    return result;
  };
  const created = async (o: Opts = {}, json: unknown = body()) => {
    const annotation = randomUUID();
    const response = await put(annotation, randomUUID(), 0, json, o);
    expect(response.status).toBe(201);
    return annotation;
  };
  /** Runs direct SQL in one transaction; PostgreSQL must refuse it and nothing may change. */
  const refused = (statements: string[], constraint: string | string[], setup?: (t: Transaction) => Promise<void>) =>
    unchanged(async () => {
      const t = await db.transaction();
      let failure: unknown;
      try {
        if (setup) await setup(t);
        for (const sql of statements) await db.query(sql, { transaction: t });
        await t.commit();
      } catch (error) {
        failure = error;
        await t.rollback().catch(() => undefined);
      }
      expect(failure).toBeDefined();
      expect([constraint].flat()).toContain(pgError(failure).constraint ?? pgError(failure).code);
    });
  const expectNotFound = (response: Result) => {
    expect(response.status).toBe(404);
    expect(response.text).toBe(NOT_FOUND);
  };
  /** The former purge "authorization" (81.2b). Since 81.2c (F12) this setting authorizes nothing. */
  const purgeSetting = async (t: Transaction) => {
    await db.query("SET LOCAL childbex.annotation_purge = 'authorized'", { transaction: t });
  };
  /** Like `refused`, and the refusal's DETAIL (the missing purge conditions). */
  const refusedDetail = async (statements: string[], constraint: string, setup?: (t: Transaction) => Promise<void>) => {
    let detail: string | undefined;
    await unchanged(async () => {
      const t = await db.transaction();
      let failure: unknown;
      try {
        if (setup) await setup(t);
        for (const sql of statements) await db.query(sql, { transaction: t });
        await t.commit();
      } catch (error) {
        failure = error;
        await t.rollback().catch(() => undefined);
      }
      expect(failure).toBeDefined();
      expect(pgError(failure).constraint).toBe(constraint);
      detail = (pgError(failure) as { detail?: string }).detail;
    });
    return detail;
  };

  // ----------------------------------------------------------- the matrix
  it('lifecycle: create 201, unchanged, update, delete (tombstone), restore the same id; one ledger step per revision', async () => {
    const annotation = randomUUID();
    const first = await put(annotation, randomUUID(), 0, body());
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ id: annotation, revision: 1, deleted: false, action: 'created', replayed: false });
    expect(first.json.current.imageSha256).toBe(SHA('1'));
    expect((await put(annotation, randomUUID(), 1, body())).json).toMatchObject({ action: 'unchanged', revision: 1 });
    const moved = body(I1, 1, SHA('1'), { geometry: { points: [[11, 21], [101, 121]] } });
    expect((await put(annotation, randomUUID(), 1, moved)).json).toMatchObject({ action: 'updated', revision: 2 });
    const gone = await del(annotation, randomUUID(), 2);
    expect(gone.json).toMatchObject({ action: 'deleted', revision: 3, deleted: true });
    expect(gone.json.current.representation).toBeNull();
    expect((await list()).json.items.map((i: { id: string }) => i.id)).not.toContain(annotation);
    // A repeated delete of the tombstone is recorded as 'unchanged'; the tombstone keeps its content.
    expect((await del(annotation, randomUUID(), 3)).json).toMatchObject({ action: 'unchanged', revision: 3, deleted: true });
    expect((await row(annotation)).representation).toEqual(moved.representation);
    expect((await put(annotation, randomUUID(), 3, moved)).json).toMatchObject({ action: 'restored', revision: 4 });
    const steps = await ledger(annotation);
    expect(steps.map((s) => [s.action, s.revisionBefore, s.revisionAfter])).toEqual([
      ['created', 0, 1], ['unchanged', 1, 1], ['updated', 1, 2], ['deleted', 2, 3], ['unchanged', 3, 3], ['restored', 3, 4],
    ]);
    // The ledger keeps a digest, never geometry or notes.
    expect(JSON.stringify(steps)).not.toMatch(/synthetic note|points|geometry|label|colour/);
    expect(Object.keys(steps[0]).sort()).toEqual([
      'action', 'actorId', 'annotationId', 'createdAt', 'id', 'mutationId', 'ownerId', 'projectId',
      'purgeAuthorizationId', // 81.2c (F12): the purge's recorded authorization (an id, no content)
      'requestHash', 'responseStatus', 'resultDeleted', 'revisionAfter', 'revisionBefore', 'seriesId',
    ]);
  });

  it('never stores measured values, calibration values or DICOM data: such fields are refused and nothing is written', async () => {
    for (const json of [
      { ...body(), representation: { ...rep(), value: { length: 12.3 } } },
      { ...body(), representation: { ...rep(), geometry: { points: [[1, 1], [2, 2]], length: 1.4 } } },
      { ...body(), representation: { ...rep(), image: { ...rep().image, pixelSpacing: [0.7, 0.7] } } },
      { ...body(), representation: { ...rep(), dicom: 'AAAA' } },
    ]) {
      const response = await unchanged(() => put(randomUUID(), randomUUID(), 0, json));
      expect(response.status).toBe(422);
      expect(response.json.code).toBe('INVALID_ANNOTATION:shape');
    }
    for (const json of [
      { ...body(), pixelSpacing: [0.7, 0.7] },
      { ...body(), measurement: 12.3 },
      { ...body(), calibrationBasis: 0.7 },
      { ...body(), calibrationBasis: '0.7 mm/px; spacing' },
    ])
      expect((await unchanged(() => put(randomUUID(), randomUUID(), 0, json))).status).toBe(400);
    const columns = await select(
      db,
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE 'project_image_annotation%'"
    );
    expect(columns.map((c) => c.column_name)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/spacing|length|area|measure|pixel|dicom/i)])
    );
  });

  it('strict request validation: invalid JSON, missing keys and explicit nulls are refused before any write', async () => {
    const annotation = randomUUID();
    const missing = (key: string) => {
      const json: Record<string, unknown> = body();
      delete json[key];
      return json;
    };
    const cases: [string, () => Promise<Result>][] = [
      ['truncated JSON', () => put(annotation, randomUUID(), 0, undefined, { raw: '{"patientImageId":' })],
      ['JSON null', () => put(annotation, randomUUID(), 0, undefined, { raw: 'null' })],
      ['JSON array', () => put(annotation, randomUUID(), 0, undefined, { raw: '[]' })],
      ['JSON string', () => put(annotation, randomUUID(), 0, undefined, { raw: '"text"' })],
      ['missing patientImageId', () => put(annotation, randomUUID(), 0, missing('patientImageId'))],
      ['missing imageSha256', () => put(annotation, randomUUID(), 0, missing('imageSha256'))],
      ['missing imageFingerprint', () => put(annotation, randomUUID(), 0, missing('imageFingerprint'))],
      ['missing representation', () => put(annotation, randomUUID(), 0, missing('representation'))],
      ['null patientImageId', () => put(annotation, randomUUID(), 0, { ...body(), patientImageId: null })],
      ['null imageSha256', () => put(annotation, randomUUID(), 0, { ...body(), imageSha256: null })],
      ['null imageFingerprint', () => put(annotation, randomUUID(), 0, { ...body(), imageFingerprint: null })],
      ['uppercase imageSha256', () => put(annotation, randomUUID(), 0, { ...body(), imageSha256: SHA('A') })],
      // (The seeded image ids are all digits, so upper-casing one would not change it.)
      ['uppercase patientImageId', () => put(annotation, randomUUID(), 0, { ...body(), patientImageId: 'ABCDEF01-ABCD-4ABC-ABCD-ABCDEF012345' })],
      ['uppercase annotation id', () => put(annotation.toUpperCase().replace(/^[0-9]/, 'A'), randomUUID(), 0, body())],
      ['uppercase Idempotency-Key', () => put(annotation, 'ABCDEF01-ABCD-4ABC-ABCD-ABCDEF012345', 0, body())],
      ['no If-Match', () => call('PUT', writePath(annotation), { 'idempotency-key': randomUUID() }, body())],
      ['no Idempotency-Key', () => call('PUT', writePath(annotation), { 'if-match': '"0"' }, body())],
      ['non-UUID key', () => call('PUT', writePath(annotation), { 'idempotency-key': 'not-a-uuid', 'if-match': '"0"' }, body())],
      ['unquoted If-Match', () => call('PUT', writePath(annotation), { 'idempotency-key': randomUUID(), 'if-match': '0' }, body())],
      ['leading-zero If-Match', () => call('PUT', writePath(annotation), { 'idempotency-key': randomUUID(), 'if-match': '"01"' }, body())],
      ['DELETE If-Match 0', () => call('DELETE', writePath(annotation), { 'idempotency-key': randomUUID(), 'if-match': '"0"' }, undefined)],
    ];
    for (const [label, request] of cases) {
      // The label is kept in the compared value so a failure names its case.
      const before = await state();
      const response = await request();
      const databaseUnchanged = (await state()) === before;
      expect([label, response.status, response.json, databaseUnchanged]).toEqual([
        label,
        400,
        { code: 'INVALID_REQUEST', message: 'Invalid request.' },
        true,
      ]);
    }
    // A path id that is not a UUID at all is refused earlier, by the shared
    // fets params schema (the same 400 body as every other route), before the
    // handler runs; still a 400 that writes nothing.
    const before = await state();
    const response = await call('PUT', writePath('not-a-uuid'), { 'idempotency-key': randomUUID(), 'if-match': '"0"' }, body());
    expect([response.status, response.json?.errors?.map((e: { name: string; path: string }) => [e.name, e.path])]).toEqual([
      400,
      [['params', '/annotationId']],
    ]);
    expect(await state()).toBe(before);
    // An explicit null representation, or nulls inside it, are refused by the validator (422).
    for (const representation of [null, { ...rep(), label: null }, { ...rep(), image: null }, { ...rep(), geometry: { points: null } }]) {
      const response = await unchanged(() => put(randomUUID(), randomUUID(), 0, { ...body(), representation }));
      expect(response.status).toBe(422);
      expect(response.json.code).toMatch(/^INVALID_ANNOTATION:/);
    }
    // calibrationBasis may be explicitly null (no calibration source), never a measured value.
    expect((await put(randomUUID(), randomUUID(), 0, { ...body(), calibrationBasis: null })).status).toBe(201);
    expect(await row(annotation)).toBeUndefined();
  });

  it('two projects sharing one physical Series: independent sets; ids and keys never cross (uniform 404)', async () => {
    const key = randomUUID();
    const annotation = randomUUID();
    expect((await put(annotation, key, 0, body(), { project: A })).status).toBe(201);
    expect((await list({ project: B })).json.items).toEqual([]);
    const responses = await unchanged(async () => [
      await put(annotation, randomUUID(), 1, body(), { project: B }),
      await put(annotation, key, 0, body(), { project: B }), // A's committed key, replayed from B
      await put(annotation, randomUUID(), 0, body(), { project: B }),
      await del(annotation, randomUUID(), 1, { project: B }),
      await put(randomUUID(), randomUUID(), 1, body(), { project: B }),
    ]);
    responses.forEach(expectNotFound);
    const inB = await created({ project: B });
    expect((await list({ project: A })).json.items.map((i: { id: string }) => i.id)).not.toContain(inB);
    expect((await list({ project: B })).json.items.map((i: { id: string }) => i.id)).toEqual([inB]);
  });

  it("two independent reviewers: no read, write, delete, takeover or replay of the other's annotations", async () => {
    const key = randomUUID();
    const annotation = randomUUID();
    expect((await put(annotation, key, 0, body(), { user: 'r1' })).status).toBe(201);
    expect((await list({ user: 'r2' })).json.items.map((i: { id: string }) => i.id)).not.toContain(annotation);
    const responses = await unchanged(async () => [
      await put(annotation, randomUUID(), 1, body(), { user: 'r2' }),
      await put(annotation, randomUUID(), 0, body(), { user: 'r2' }),
      await del(annotation, randomUUID(), 1, { user: 'r2' }),
      await put(annotation, key, 0, body(), { user: 'r2' }),
      await put(annotation, key, 0, { ...body(), imageFingerprint: `v1:${'d'.repeat(64)}` }, { user: 'r2' }),
      await del(annotation, key, 1, { user: 'r2' }),
      // "never existed" looks the same
      await put(randomUUID(), randomUUID(), 1, body(), { user: 'r2' }),
    ]);
    responses.forEach(expectNotFound);
    expect((await ledger(annotation)).length).toBe(1);
  });

  it('wrong hierarchy: wrong patient, Study, Series or a non-member Series is the uniform 404', async () => {
    const annotation = await created();
    const responses = await unchanged(async () => [
      await list({ patient: randomUUID() }),
      await list({ series: randomUUID() }),
      await list({ project: B, series: ONLY_A }), // a Series of the patient that B does not contain
      await put(annotation, randomUUID(), 1, body(), { patient: randomUUID() }),
      await put(annotation, randomUUID(), 1, body(), { study: randomUUID() }),
      await put(annotation, randomUUID(), 1, body(), { series: ONLY_A }), // the annotation lives in SERIES
      await put(randomUUID(), randomUUID(), 0, body(I_ONLY_A, 6, SHA('6')), { project: B, series: ONLY_A }),
      await put(randomUUID(), randomUUID(), 0, body(), { project: randomUUID() }),
      await del(annotation, randomUUID(), 1, { study: randomUUID() }),
      await del(annotation, randomUUID(), 1, { series: ONLY_A }),
      await del(annotation, randomUUID(), 1, { patient: randomUUID() }),
    ]);
    responses.forEach(expectNotFound);
  });

  it('roles: no token 401; untrusted-client doctor, ordinary user and dashboard admin 403; trusted ChildBEx client roles allowed', async () => {
    const responses = await unchanged(async () => [
      [await list({ user: null }), 401],
      [await list({ roles: 'user' }), 403], // the token's 'untrusted' client grants doctor+principle
      [await list({ roles: 'offline_access' }), 403],
      [await put(randomUUID(), randomUUID(), 0, body(), { roles: 'user' }), 403],
      [await put(randomUUID(), randomUUID(), 0, body(), { dashboard: 'admin' }), 403],
      [await del(randomUUID(), randomUUID(), 1, { roles: 'user', dashboard: 'admin' }), 403],
    ] as const);
    for (const [response, status] of responses) expect(response.status).toBe(status);
    expect((await list({ roles: 'user', clientRoles: 'doctor' })).status).toBe(200);
    expect((await put(randomUUID(), randomUUID(), 0, body(), { roles: 'user', clientRoles: 'principle' })).status).toBe(201);
  });

  it('archived project (#99): reads and writes are the uniform 404, data and history are kept; restoring makes them accessible again', async () => {
    const annotation = await created({ project: ARCHIVED });
    const before = { row: await row(annotation), ledger: await ledger(annotation) };
    expect((await admin81('archive', ARCHIVED)).status).toBe(200);
    try {
      const responses = await unchanged(async () => [
        await list({ project: ARCHIVED }),
        await put(annotation, randomUUID(), 1, body(), { project: ARCHIVED }),
        await put(randomUUID(), randomUUID(), 0, body(), { project: ARCHIVED }),
        await del(annotation, randomUUID(), 1, { project: ARCHIVED }),
      ]);
      responses.forEach(expectNotFound);
      expect({ row: await row(annotation), ledger: await ledger(annotation) }).toEqual(before);
    } finally {
      expect((await admin81('restore', ARCHIVED)).status).toBe(200);
    }
    expect((await list({ project: ARCHIVED })).json.items.map((i: { id: string }) => i.id)).toContain(annotation);
    const edit = await put(annotation, randomUUID(), 1, body(I1, 1, SHA('1'), { style: { colour: '#00ffaa' } }), { project: ARCHIVED });
    expect(edit.json.revision).toBe(2);
  });

  it('archived project: a committed request is not replayed while archived (fail closed) and is replayed after restoration', async () => {
    const annotation = randomUUID();
    const key = randomUUID();
    expect((await put(annotation, key, 0, body(), { project: ARCHIVED })).status).toBe(201);
    expect((await admin81('archive', ARCHIVED)).status).toBe(200);
    try {
      expectNotFound(await unchanged(() => put(annotation, key, 0, body(), { project: ARCHIVED })));
    } finally {
      expect((await admin81('restore', ARCHIVED)).status).toBe(200);
    }
    expect((await put(annotation, key, 0, body(), { project: ARCHIVED })).json).toMatchObject({ replayed: true, revision: 1 });
  });

  it('idempotency and F2 replay: same key/body replays the applied outcome plus current; another body is 422', async () => {
    const annotation = randomUUID();
    const key = randomUUID();
    expect((await put(annotation, key, 0, body())).status).toBe(201);
    const moved = body(I1, 1, SHA('1'), { geometry: { points: [[12, 22], [102, 122]] } });
    expect((await put(annotation, randomUUID(), 1, moved)).json.revision).toBe(2);
    const replay = await unchanged(() => put(annotation, key, 0, body()));
    expect(replay.status).toBe(201);
    expect(replay.json).toMatchObject({ revision: 1, action: 'created', replayed: true });
    expect(replay.json.current.revision).toBe(2);
    expect(replay.json.current.representation).toEqual(moved.representation);
    const reused = await unchanged(() => put(annotation, key, 0, moved));
    expect(reused.status).toBe(422);
    expect(reused.json.code).toBe('MUTATION_ID_REUSED');
    // A delete key replays its own outcome; reused for a PUT it is MUTATION_ID_REUSED.
    const deleteKey = randomUUID();
    expect((await del(annotation, deleteKey, 2)).json).toMatchObject({ action: 'deleted', revision: 3 });
    expect((await unchanged(() => del(annotation, deleteKey, 2))).json).toMatchObject({ action: 'deleted', revision: 3, replayed: true });
    expect((await unchanged(() => put(annotation, deleteKey, 2, moved))).json.code).toBe('MUTATION_ID_REUSED');
    expect((await ledger(annotation)).length).toBe(3);
  });

  it('maintenance freeze: new writes are REVIEW_FROZEN; committed requests are replayed without another write', async () => {
    const annotation = randomUUID();
    const key = randomUUID();
    expect((await put(annotation, key, 0, body())).status).toBe(201);
    const deleteKey = randomUUID();
    const second = randomUUID();
    expect((await put(second, randomUUID(), 0, body())).status).toBe(201);
    expect((await del(second, deleteKey, 1)).status).toBe(200);
    await db.query(
      `INSERT INTO review_freezes (id, scope, reason, "frozenById", "frozenByName", "frozenAt")
       VALUES (:id, 'global', 'synthetic #81 test', 'synthetic', 'Synthetic', now())`,
      { replacements: { id: randomUUID() } }
    );
    try {
      const results = await unchanged(async () => [
        await put(randomUUID(), randomUUID(), 0, body()),
        await put(annotation, randomUUID(), 1, body(I1, 1, SHA('1'), { style: { colour: '#000000' } })),
        await del(annotation, randomUUID(), 1),
        await put(second, randomUUID(), 2, body()), // restore
        await put(annotation, key, 0, body()), // replay
        await del(second, deleteKey, 1), // replay
      ]);
      for (const frozen of results.slice(0, 4)) {
        expect(frozen.status).toBe(409);
        expect(frozen.json.code).toBe('REVIEW_FROZEN');
      }
      expect(results[4].status).toBe(201);
      expect(results[4].json).toMatchObject({ replayed: true, revision: 1 });
      expect(results[5].json).toMatchObject({ replayed: true, action: 'deleted', revision: 2 });
    } finally {
      await db.query(
        `UPDATE review_freezes SET "unfrozenAt" = now(), "unfrozenById" = 'synthetic', "unfrozenByName" = 'Synthetic'
         WHERE "unfrozenAt" IS NULL`
      );
    }
    expect((await put(annotation, randomUUID(), 1, body(I1, 1, SHA('1'), { style: { colour: '#000000' } }))).status).toBe(200);
  });

  it('snapshot capture lock: new writes are REVIEW_LOCKED while the exclusive lock is held; replays still answer', async () => {
    const annotation = randomUUID();
    const key = randomUUID();
    expect((await put(annotation, key, 0, body())).status).toBe(201);
    const capture = await db.transaction();
    await db.query('SELECT pg_advisory_xact_lock(:key)', { replacements: { key: REVIEW_FREEZE_LOCK_KEY }, transaction: capture });
    try {
      const results = await unchanged(async () => [
        await put(randomUUID(), randomUUID(), 0, body()),
        await put(annotation, randomUUID(), 1, body(I1, 1, SHA('1'), { style: { colour: '#123456' } })),
        await del(annotation, randomUUID(), 1),
        await put(annotation, key, 0, body()),
      ]);
      for (const locked of results.slice(0, 3)) {
        expect(locked.status).toBe(409);
        expect(locked.json.code).toBe('REVIEW_LOCKED');
      }
      expect(results[3].json).toMatchObject({ replayed: true, revision: 1 });
    } finally {
      await capture.rollback();
    }
    expect((await del(annotation, randomUUID(), 1)).status).toBe(200);
  });

  it('concurrency: identical retries commit once; conflicting retries of one key commit one body; one winner per revision', async () => {
    const annotation = randomUUID();
    const key = randomUUID();
    const twins = await Promise.all([put(annotation, key, 0, body()), put(annotation, key, 0, body()), put(annotation, key, 0, body())]);
    expect(twins.map((r) => r.status).sort()).toEqual([201, 201, 201]);
    expect(twins.filter((r) => !r.json.replayed)).toHaveLength(1);
    expect((await ledger(annotation)).length).toBe(1);

    const conflictingKey = randomUUID();
    const other = randomUUID();
    const conflicting = await Promise.all([
      put(other, conflictingKey, 0, body()),
      put(other, conflictingKey, 0, body(I1, 1, SHA('1'), { style: { colour: '#abcdef' } })),
    ]);
    expect(conflicting.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(conflicting.find((r) => r.status === 422)?.json.code).toBe('MUTATION_ID_REUSED');
    expect((await ledger(other)).length).toBe(1);

    const edits = await Promise.all(
      [30, 40, 50].map((x) => put(annotation, randomUUID(), 1, body(I1, 1, SHA('1'), { geometry: { points: [[x, x], [x + 1, x + 1]] } })))
    );
    expect(edits.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    for (const loser of edits.filter((r) => r.status === 409)) {
      expect(loser.json.code).toBe('REVISION_CONFLICT');
      expect(loser.json.current.revision).toBe(2);
    }
    // An edit and a delete race on revision 2.
    const race = await Promise.all([
      put(annotation, randomUUID(), 2, body(I1, 1, SHA('1'), { style: { colour: '#010101' } })),
      del(annotation, randomUUID(), 2),
    ]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await row(annotation)).revision).toBe(3);
    if (!(await row(annotation)).deleted) expect((await del(annotation, randomUUID(), 3)).status).toBe(200);
    // Two restores race on the tombstone; then two deletes race on the restored row.
    const tombstone = (await row(annotation)).revision as number;
    const restores = await Promise.all([
      put(annotation, randomUUID(), tombstone, body()),
      put(annotation, randomUUID(), tombstone, body(I1, 1, SHA('1'), { style: { colour: '#020202' } })),
    ]);
    expect(restores.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(restores.find((r) => r.status === 200)?.json.action).toBe('restored');
    const deletes = await Promise.all([del(annotation, randomUUID(), tombstone + 1), del(annotation, randomUUID(), tombstone + 1)]);
    expect(deletes.map((r) => r.status).sort()).toEqual([200, 409]);
    const final = await row(annotation);
    expect(final).toMatchObject({ deleted: true, revision: tombstone + 2 });
    const steps = await ledger(annotation);
    expect(steps.filter((s) => s.action !== 'unchanged').map((s) => s.revisionAfter)).toEqual(
      Array.from({ length: final.revision }, (_, i) => i + 1)
    );
  });

  it('concurrent creates of one id with different keys: one 201, the other REVISION_CONFLICT; across projects the uniform 404', async () => {
    const annotation = randomUUID();
    const creates = await Promise.all([put(annotation, randomUUID(), 0, body()), put(annotation, randomUUID(), 0, body())]);
    expect(creates.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(creates.find((r) => r.status === 409)?.json.code).toBe('REVISION_CONFLICT');
    const crossScope = randomUUID();
    const scopes = await Promise.all([
      put(crossScope, randomUUID(), 0, body(), { project: A }),
      put(crossScope, randomUUID(), 0, body(), { project: B }),
    ]);
    expect(scopes.map((r) => r.status).sort()).toEqual([201, 404]);
    expect(scopes.find((r) => r.status === 404)?.text).toBe(NOT_FOUND);
    expect((await ledger(crossScope)).length).toBe(1);
  });

  it('stale revisions and ABA: an old revision never applies, even when the content matches again', async () => {
    const annotation = await created();
    const x = body();
    const y = body(I1, 1, SHA('1'), { style: { colour: '#00ff00' } });
    expect((await put(annotation, randomUUID(), 1, y)).json.revision).toBe(2);
    expect((await put(annotation, randomUUID(), 2, x)).json.revision).toBe(3); // back to X: A-B-A
    for (const [expected, json] of [[1, x], [1, y], [2, x], [2, y], [0, x], [4, x]] as const) {
      const stale = await unchanged(() => put(annotation, randomUUID(), expected, json));
      expect(stale.status).toBe(409);
      expect(stale.json.code).toBe('REVISION_CONFLICT');
      expect(stale.json.current.revision).toBe(3);
    }
    for (const expected of [1, 2, 4]) expect((await unchanged(() => del(annotation, randomUUID(), expected))).json.code).toBe('REVISION_CONFLICT');
  });

  it('F1 image SHA-256: mismatch refused; a replaced file blocks edit and restore, not delete; the list flags it', async () => {
    expect((await unchanged(() => put(randomUUID(), randomUUID(), 0, body(I1, 1, SHA('7'))))).json.code).toBe('IMAGE_VERSION_MISMATCH');
    const annotation = await created({}, body(I_SWAP, 9, SHA('9')));
    await db.query('UPDATE patients_images SET "fileSha256" = :sha WHERE id = :id', { replacements: { sha: SHA('a'), id: I_SWAP } });
    expect((await unchanged(() => put(annotation, randomUUID(), 1, body(I_SWAP, 9, SHA('9'))))).json.code).toBe('IMAGE_VERSION_MISMATCH');
    expect(
      (await unchanged(() => put(annotation, randomUUID(), 1, body(I_SWAP, 9, SHA('a'), { style: { colour: '#000000' } })))).json.code
    ).toBe('IMAGE_CHANGED');
    expect((await unchanged(() => put(randomUUID(), randomUUID(), 0, body(I_SWAP, 9, SHA('9'))))).json.code).toBe('IMAGE_VERSION_MISMATCH');
    const flagged = (await list()).json.items.find((i: { id: string }) => i.id === annotation);
    expect(flagged).toMatchObject({ imageChanged: true, imageSha256: SHA('9') });
    expect((await del(annotation, randomUUID(), 1)).status).toBe(200);
    expect((await unchanged(() => put(annotation, randomUUID(), 2, body(I_SWAP, 9, SHA('a'))))).json.code).toBe('IMAGE_CHANGED');
    expect((await row(annotation)).imageSha256).toBe(SHA('9'));
    // A new annotation binds to the new file.
    expect((await put(randomUUID(), randomUUID(), 0, body(I_SWAP, 9, SHA('a')))).status).toBe(201);
  });

  it('no authoritative stored hash: creates refused; an annotation whose image later loses its hash cannot be edited, only deleted', async () => {
    expect((await unchanged(() => put(randomUUID(), randomUUID(), 0, body(I_NOSHA, 3, SHA('3'))))).json.code).toBe('IMAGE_NOT_ANNOTATABLE');
    const annotation = await created({}, body(I_LATE, 7, SHA('8')));
    await db.query('UPDATE patients_images SET "fileSha256" = NULL WHERE id = :id', { replacements: { id: I_LATE } });
    expect(
      (await unchanged(() => put(annotation, randomUUID(), 1, body(I_LATE, 7, SHA('8'), { style: { colour: '#000000' } })))).json.code
    ).toBe('IMAGE_NOT_ANNOTATABLE');
    expect((await list()).json.items.find((i: { id: string }) => i.id === annotation).imageChanged).toBe(true);
    expect((await del(annotation, randomUUID(), 1)).status).toBe(200);
    expect((await unchanged(() => put(annotation, randomUUID(), 2, body(I_LATE, 7, SHA('8'))))).json.code).toBe('IMAGE_NOT_ANNOTATABLE');
  });

  it('image identity and binding: never moves to another image; SOP identity must match; unannotatable images refused', async () => {
    const annotation = await created();
    expect((await unchanged(() => put(annotation, randomUUID(), 1, body(I2, 2, SHA('2'))))).json.code).toBe('IMAGE_BINDING_IMMUTABLE');
    expect((await unchanged(() => put(randomUUID(), randomUUID(), 0, body(I1, 2, SHA('1'))))).json.code).toBe('IMAGE_IDENTITY_MISMATCH');
    for (const [image, n, sha] of [[I_MULTI, 4, SHA('4')], [I_BROKEN, 5, SHA('5')]] as const)
      expect((await unchanged(() => put(randomUUID(), randomUUID(), 0, body(image, n, sha)))).json.code).toBe('IMAGE_NOT_ANNOTATABLE');
    // An image of another Series of the same project, or an unknown image, is not in this Series.
    expectNotFound(await unchanged(() => put(randomUUID(), randomUUID(), 0, body(I_ONLY_A, 6, SHA('6')))));
    expectNotFound(await unchanged(() => put(randomUUID(), randomUUID(), 0, body(randomUUID(), 1, SHA('1')))));
  });

  it('F10: the kind is immutable through the API and in PostgreSQL', async () => {
    const annotation = await created();
    const asRectangle = body(I1, 1, SHA('1'), { kind: 'rectangle', geometry: { points: [[1, 2], [3, 4]] } });
    const response = await unchanged(() => put(annotation, randomUUID(), 1, asRectangle));
    expect(response.status).toBe(409);
    expect(response.json.code).toBe('ANNOTATION_KIND_IMMUTABLE');
    expect((await del(annotation, randomUUID(), 1)).status).toBe(200);
    expect((await unchanged(() => put(annotation, randomUUID(), 2, asRectangle))).json.code).toBe('ANNOTATION_KIND_IMMUTABLE');
    const rectangle = JSON.stringify(rep(1, { kind: 'rectangle', geometry: { points: [[1, 2], [3, 4]] } }));
    await refused([`UPDATE project_image_annotations SET kind = 'rectangle' WHERE id = '${annotation}'`], 'pia_identity_immutable');
    await refused(
      [
        `UPDATE project_image_annotations SET kind = 'rectangle', representation = '${rectangle}'::jsonb,
           revision = revision + 1, deleted = false, "deletedAt" = NULL WHERE id = '${annotation}'`,
      ],
      'pia_identity_immutable'
    );
    await refused([`UPDATE project_image_annotations SET kind = 'ellipse' WHERE id = '${annotation}'`], 'pia_identity_immutable');
  });

  it('invalid representations and geometry: refused by the API (422) and by the PostgreSQL CHECK', async () => {
    for (const [patch, code] of [
      [{ geometry: { points: [[-1, 0], [1, 1]] } }, 'INVALID_ANNOTATION:outOfBounds'],
      [{ geometry: { points: [[0, 0], [257, 1]] } }, 'INVALID_ANNOTATION:outOfBounds'],
      [{ geometry: { points: [[0, 0]] } }, 'INVALID_ANNOTATION:badGeometry'],
      [{ geometry: { points: [[0, 0], [1, 'x']] } }, 'INVALID_ANNOTATION:badGeometry'],
      [{ kind: 'rectangle', geometry: { points: [[3, 4], [1, 2]] } }, 'INVALID_ANNOTATION:badGeometry'],
      [{ label: null }, 'INVALID_ANNOTATION:shape'],
      [{ image: { sopInstanceUid: sop(1), sopClassUid: CLASS, frame: 1 } }, 'INVALID_ANNOTATION:unsupportedFrame'],
      [{ style: { colour: 'red' } }, 'INVALID_ANNOTATION:badStyle'],
      [{ kind: 'ellipse' }, 'INVALID_ANNOTATION:unsupportedKind'],
      [{ schemaVersion: 2 }, 'INVALID_ANNOTATION:unsupportedVersion'],
      [{ label: { expression: 'x'.repeat(1001), position: null } }, 'INVALID_ANNOTATION:badLabel'],
    ] as const) {
      const response = await unchanged(() => put(randomUUID(), randomUUID(), 0, body(I1, 1, SHA('1'), patch)));
      expect(response.status).toBe(422);
      expect(response.json.code).toBe(code);
    }
    const annotation = await created();
    const set = (json: string) =>
      `UPDATE project_image_annotations SET representation = '${json.replace(/'/g, "''")}'::jsonb, revision = revision + 1 WHERE id = '${annotation}'`;
    const valid = rep();
    for (const json of [
      '[]',
      '"text"',
      JSON.stringify({ ...valid, label: undefined }),
      JSON.stringify({ ...valid, label: null }),
      JSON.stringify({ ...valid, image: { ...valid.image, frame: 2 } }),
      JSON.stringify({ ...valid, image: { ...valid.image, sopInstanceUid: null } }),
      JSON.stringify({ ...valid, image: { ...valid.image, sopInstanceUid: '1.02.3' } }),
      JSON.stringify({ ...valid, kind: 'rectangle' }),
      JSON.stringify({ ...valid, schemaVersion: 2 }),
      JSON.stringify({ ...valid, measurement: { length: 1 } }),
      JSON.stringify({ ...valid, geometry: { points: [[1, 1]] } }),
      JSON.stringify({ ...valid, geometry: { points: [[1, 1], [2, '2']] } }),
      JSON.stringify({ ...valid, geometry: { points: [[1, 1], [2, 2]], extra: true } }),
      JSON.stringify({ ...valid, style: { colour: '#FFFFFF' } }),
      JSON.stringify({ ...valid, label: { expression: 'a\u0007b', position: null } }),
      JSON.stringify({ ...valid, label: { expression: 'x'.repeat(1001), position: null } }),
      JSON.stringify({ ...valid, label: { expression: 'x', position: [1] } }),
      // Over the 8192-byte backstop (a valid v1 representation cannot reach it).
      JSON.stringify({ ...valid, label: { expression: 'x'.repeat(9000), position: null } }),
    ])
      await refused([set(json)], 'pia_representation');
    // A JSON null is not a representation; an SQL NULL is only a purge (I7).
    await refused([set('null')], 'pia_representation');
    await refused([`UPDATE project_image_annotations SET representation = NULL, revision = revision + 1 WHERE id = '${annotation}'`], 'pia_purge');
    // A rectangle whose corners are not normalized.
    const rectangle = await created({}, body(I1, 1, SHA('1'), { kind: 'rectangle', geometry: { points: [[1, 2], [3, 4]] } }));
    const flipped = JSON.stringify(rep(1, { kind: 'rectangle', geometry: { points: [[3, 4], [1, 2]] } }));
    await refused(
      [`UPDATE project_image_annotations SET representation = '${flipped}'::jsonb, revision = revision + 1 WHERE id = '${rectangle}'`],
      'pia_representation'
    );
  });

  it('PostgreSQL invariants I1–I10 under direct SQL (each refusal leaves the database unchanged)', async () => {
    const annotation = await created();
    const where = `WHERE id = '${annotation}'`;
    const moved = JSON.stringify(rep(1, { geometry: { points: [[5, 5], [6, 6]] } }));
    // I1: identity fields never change (F10 kind above).
    for (const set of [
      `"projectId" = '${B}'`, `"seriesId" = '${ONLY_A}'`, `"patientImageId" = '${I2}'`, `"ownerId" = 'sub-r2'`,
      `"imageSha256" = '${SHA('2')}'`, `"createdAt" = now() - interval '1 day'`, `id = '${randomUUID()}'`,
      `"schemaVersion" = 2`,
    ])
      await refused([`UPDATE project_image_annotations SET ${set} ${where}`], 'pia_identity_immutable');
    // I2: never deleted or truncated.
    await refused([`DELETE FROM project_image_annotations ${where}`], 'pia_no_delete');
    await refused(['TRUNCATE project_image_annotations CASCADE'], ['pia_no_delete', 'piam_append_only']);
    // I3: no content change without a revision step; steps of exactly one.
    await refused([`UPDATE project_image_annotations SET representation = '${moved}'::jsonb ${where}`], 'pia_revision_required');
    await refused([`UPDATE project_image_annotations SET "imageFingerprint" = 'v1:${'f'.repeat(64)}' ${where}`], 'pia_revision_required');
    await refused([`UPDATE project_image_annotations SET "calibrationBasis" = 'x' ${where}`], 'pia_revision_required');
    await refused([`UPDATE project_image_annotations SET deleted = true, "deletedAt" = now() ${where}`], 'pia_revision_required');
    await refused([`UPDATE project_image_annotations SET revision = revision + 2, representation = '${moved}'::jsonb ${where}`], 'pia_revision_step');
    await refused([`UPDATE project_image_annotations SET revision = 0 ${where}`], 'pia_revision_step');
    // I3: a revision without its ledger step (checked at COMMIT).
    await refused([`UPDATE project_image_annotations SET revision = revision + 1, representation = '${moved}'::jsonb ${where}`], 'piam_consistent');
    // I5: the ledger is append-only (no modification, deletion or truncation).
    await refused([`UPDATE project_image_annotation_mutations SET "responseStatus" = 200 WHERE "annotationId" = '${annotation}'`], 'piam_append_only');
    await refused([`UPDATE project_image_annotation_mutations SET "requestHash" = '${'0'.repeat(64)}' WHERE "annotationId" = '${annotation}'`], 'piam_append_only');
    await refused([`DELETE FROM project_image_annotation_mutations WHERE "annotationId" = '${annotation}'`], 'piam_append_only');
    await refused(['TRUNCATE project_image_annotation_mutations'], 'piam_append_only');
    const ledgerInsert = (patch: Partial<Record<string, string>>) => {
      const v = {
        owner: "'sub-r1'", actor: '', project: `'${A}'`, series: `'${SERIES}'`, action: "'updated'",
        before: '1', after: '2', deleted: 'false', status: '200', key: `'${randomUUID()}'`, hash: `'${'e'.repeat(64)}'`,
        ...patch,
      };
      return `INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId",
        "projectId", "seriesId", "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted",
        "requestHash", "responseStatus", "createdAt")
        VALUES ('${annotation}', ${v.key}, ${v.owner}, ${v.project}, ${v.series}, ${v.actor || v.owner}, ${v.action},
        ${v.before}, ${v.after}, ${v.deleted}, ${v.hash}, ${v.status}, now())`;
    };
    // I6: a ledger row's owner and scope are its annotation's; the actor is the owner.
    await refused([ledgerInsert({ owner: "'sub-r2'" })], 'piam_scope');
    await refused([ledgerInsert({ project: `'${B}'` })], 'piam_scope');
    await refused([ledgerInsert({ series: `'${ONLY_A}'` })], 'piam_scope');
    await refused([ledgerInsert({ actor: "'sub-r2'" })], 'piam_actor');
    // I3/I4: missing, duplicated or inconsistent ledger steps.
    await refused([ledgerInsert({})], 'piam_consistent');
    await refused([ledgerInsert({ action: "'created'", before: '0', after: '1', status: '201' })], 'piam_revision');
    await refused([ledgerInsert({ action: "'updated'", before: '1', after: '3' })], 'piam_step');
    await refused([ledgerInsert({ action: "'deleted'", deleted: 'false' })], 'piam_result');
    await refused([ledgerInsert({ action: "'unchanged'", before: '5', after: '5' })], 'piam_consistent');
    await refused([ledgerInsert({ status: '201' })], 'piam_status');
    await refused([ledgerInsert({ key: 'NULL' })], 'piam_mutation');
    await refused([ledgerInsert({ hash: "'not-a-digest'" })], 'piam_request_hash');
    const firstKey = (await ledger(annotation))[0].mutationId;
    await refused([ledgerInsert({ action: "'unchanged'", before: '1', after: '1', key: `'${firstKey}'` })], 'piam_key');
    // Row and step change together, but the step does not describe the row.
    await refused(
      [
        `UPDATE project_image_annotations SET revision = 2, representation = '${moved}'::jsonb, "updatedAt" = now() ${where}`,
        ledgerInsert({ action: "'deleted'", deleted: 'true' }),
      ],
      'piam_consistent'
    );
    // I4: a row without its 'created' ledger row.
    await refused([insertAnnotationSql(randomUUID())[0]], 'piam_consistent');
    // Scope FKs: a Series that is not a member of the project.
    await refused(
      insertAnnotationSql(randomUUID(), { project: B, series: ONLY_A, image: I_ONLY_A, n: 6, sha: SHA('6') }),
      'pia_project_series_fk'
    );
    // An image outside the row's Series: I10 (image in the Series, same file) refuses before the FK.
    await refused(insertAnnotationSql(randomUUID(), { image: I_ONLY_A, n: 6, sha: SHA('6') }), ['pia_image_version', 'pia_series_image_fk']);
    // I7: deleted <=> deletedAt; purged => tombstone without representation.
    await refused([`UPDATE project_image_annotations SET "deletedAt" = now(), revision = revision + 1 ${where}`], 'pia_deleted_at');
    await refused([`UPDATE project_image_annotations SET representation = NULL, revision = revision + 1 ${where}`], 'pia_purge');
    // I10: a live write is bound to the image's current file (direct SQL too).
    await refused(insertAnnotationSql(randomUUID(), { image: I1, sha: SHA('2') }), 'pia_image_version');
    await refused(insertAnnotationSql(randomUUID(), { image: I_NOSHA, n: 3, sha: SHA('3') }), 'pia_image_version');
    const bound = await created({}, body(I2, 2, SHA('2')));
    await db.query('UPDATE patients_images SET "fileSha256" = :sha WHERE id = :id', { replacements: { sha: SHA('b'), id: I2 } });
    try {
      const step = (action: string, before: number, after: number, deleted: boolean) =>
        `INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId", "projectId", "seriesId",
           "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted", "requestHash", "responseStatus", "createdAt")
         VALUES ('${bound}', '${randomUUID()}', 'sub-r1', '${A}', '${SERIES}', 'sub-r1', '${action}', ${before}, ${after},
           ${deleted}, '${'e'.repeat(64)}', 200, now())`;
      const edited = JSON.stringify(rep(2, { style: { colour: '#000001' } }));
      await refused(
        [
          `UPDATE project_image_annotations SET revision = 2, representation = '${edited}'::jsonb, "updatedAt" = now() WHERE id = '${bound}'`,
          step('updated', 1, 2, false),
        ],
        'pia_image_version'
      );
      // A tombstone is still allowed on a changed file (I10 binds live writes only)…
      await db.transaction(async (t) => {
        await db.query(
          `UPDATE project_image_annotations SET revision = 2, deleted = true, "deletedAt" = now(), "updatedAt" = now() WHERE id = '${bound}'`,
          { transaction: t }
        );
        await db.query(step('deleted', 1, 2, true), { transaction: t });
      });
      // …but not its restore.
      await refused(
        [
          `UPDATE project_image_annotations SET revision = 3, deleted = false, "deletedAt" = NULL, "updatedAt" = now() WHERE id = '${bound}'`,
          step('restored', 2, 3, false),
        ],
        'pia_image_version'
      );
    } finally {
      await db.query('UPDATE patients_images SET "fileSha256" = :sha WHERE id = :id', { replacements: { sha: SHA('2'), id: I2 } });
    }
  });

  it('retention: tombstones are kept (no purge job); an unauthorized purge is refused; an authorized purge is final (410, SQL cannot revive)', async () => {
    const annotation = await created();
    const purge = `UPDATE project_image_annotations SET purged = true, "purgedAt" = now(), representation = NULL WHERE id = '${annotation}'`;
    await refused([purge], 'pia_purge_authorized', purgeSetting); // not a tombstone
    expect((await del(annotation, randomUUID(), 1)).status).toBe(200);
    const tombstone = await row(annotation);
    expect(tombstone).toMatchObject({ deleted: true, purged: false, revision: 2 });
    expect(tombstone.representation).not.toBeNull(); // kept for the approved 90 days; nothing clears it automatically
    await refused([purge], 'pia_purge_authorized'); // not authorized
    await refused([purge.replace('representation = NULL', 'representation = NULL, revision = 3')], 'pia_purge_authorized', purgeSetting);
    // 81.2c (F12): the former setting authorizes nothing.
    await refused([purge], 'pia_purge_authorized', purgeSetting);
    // Purged, but without its 'purged' ledger row: refused at COMMIT (owner fixture, purge checks off).
    await refused([purgeChecksOff, purgeEvidenceSql(annotation), purgeRowSql(annotation), purgeChecksOn], 'piam_consistent');
    // The purge itself: an owner fixture (no purge role exists here; see fixturePurgeSql).
    await db.transaction(async (t) => {
      for (const sql of fixturePurgeSql(annotation, 2)) await db.query(sql, { transaction: t });
    });
    expect(await row(annotation)).toMatchObject({ purged: true, deleted: true, revision: 2, representation: null });
    const gone = await unchanged(() => put(annotation, randomUUID(), 2, body()));
    expect(gone.status).toBe(410);
    expect(gone.json.code).toBe('ANNOTATION_PURGED');
    await refused([`UPDATE project_image_annotations SET deleted = false, "deletedAt" = NULL, revision = 3 WHERE id = '${annotation}'`], 'pia_purged_final');
    await refused([`UPDATE project_image_annotations SET "updatedAt" = now() WHERE id = '${annotation}'`], 'pia_purged_final');
    // History survives the purge.
    expect((await ledger(annotation)).map((s) => s.action)).toEqual(['created', 'deleted', 'purged']);
  });

  // ------------------------------------------------ Phase 81.2c (F11–F14)
  /** A content edit by direct SQL with its correct ledger step (rev -> rev + 1). */
  const editSql = (annotation: string, revision: number, representation: unknown, action = 'updated') => [
    `UPDATE project_image_annotations SET revision = ${revision + 1}, representation = '${JSON.stringify(representation)}'::jsonb,
       "updatedAt" = now() WHERE id = '${annotation}'`,
    ledgerStepSql(annotation, action, revision, revision + 1, false),
  ];
  const commitSql = (statements: string[]) =>
    db.transaction(async (t) => {
      for (const sql of statements) await db.query(sql, { transaction: t });
    });

  it('F11 ledger consistency: contradicting, impossible or out-of-order history is refused; valid no-ops and replays still work', async () => {
    const moved = rep(1, { geometry: { points: [[12, 22], [102, 122]] } });
    // Control: a correct direct-SQL edit with its step commits.
    const control = await created();
    await commitSql(editSql(control, 1, moved));
    expect(await row(control)).toMatchObject({ revision: 2, deleted: false });

    const live = await created();
    // An 'unchanged' entry whose resultDeleted contradicts the (live) revision it names.
    await refused([ledgerStepSql(live, 'unchanged', 1, 1, true)], 'piam_consistent');
    // 'restored' on an annotation that is live.
    await refused(editSql(live, 1, moved, 'restored'), 'piam_consistent');
    // Creation at a revision greater than 1 (with a fabricated, self-consistent history).
    const born = randomUUID();
    await refused(
      [
        insertAnnotationSql(born)[0].replace(`'sub-r1', '${SHA('1')}', 1, 1,`, `'sub-r1', '${SHA('1')}', 2, 1,`),
        ledgerStepSql(born, 'created', 0, 1, false),
        ledgerStepSql(born, 'updated', 1, 2, false),
      ],
      'pia_initial'
    );
    // Steps recorded out of revision order.
    await refused(
      [
        `UPDATE project_image_annotations SET revision = 2, representation = '${JSON.stringify(moved)}'::jsonb WHERE id = '${live}'`,
        `UPDATE project_image_annotations SET revision = 3, representation = '${JSON.stringify(rep(1))}'::jsonb WHERE id = '${live}'`,
        ledgerStepSql(live, 'updated', 2, 3, false),
        ledgerStepSql(live, 'updated', 1, 2, false),
      ],
      'piam_consistent'
    );
    // An 'unchanged' entry naming an older revision, appended later.
    const edited = await created();
    expect((await put(edited, randomUUID(), 1, body(I1, 1, SHA('1'), { style: { colour: '#010203' } }))).status).toBe(200);
    await refused([ledgerStepSql(edited, 'unchanged', 1, 1, false)], 'piam_consistent');

    // Transitions from a tombstone: 'updated' and 'deleted' are impossible there.
    const gone = await created();
    expect((await del(gone, randomUUID(), 1)).status).toBe(200);
    await refused(
      [
        `UPDATE project_image_annotations SET revision = 3, deleted = false, "deletedAt" = NULL, "updatedAt" = now() WHERE id = '${gone}'`,
        ledgerStepSql(gone, 'updated', 2, 3, false),
      ],
      'piam_consistent'
    );
    await refused(
      [`UPDATE project_image_annotations SET revision = 3, "updatedAt" = now() WHERE id = '${gone}'`, ledgerStepSql(gone, 'deleted', 2, 3, true)],
      'piam_consistent'
    );
    // A 'purged' entry naming a wrong revision (the tombstone is revision 2).
    await refused(fixturePurgeSql(gone, 2, 1), 'piam_consistent');
    // Duplicate purge entries (after one owner-fixture purge).
    await commitSql(fixturePurgeSql(gone, 2));
    await refused([purgeChecksOff, purgeLedgerSql(gone, 2), purgeChecksOn], 'piam_purge_once');
    // Nothing may follow a purge in the ledger.
    await refused([ledgerStepSql(gone, 'unchanged', 2, 2, true)], 'piam_consistent');

    // Valid no-ops and idempotent replays are preserved.
    const noop = await created();
    const putKey = randomUUID();
    expect((await put(noop, putKey, 1, body())).json).toMatchObject({ action: 'unchanged', revision: 1, replayed: false });
    expect((await put(noop, putKey, 1, body())).json).toMatchObject({ action: 'unchanged', revision: 1, replayed: true });
    expect((await del(noop, randomUUID(), 1)).json).toMatchObject({ action: 'deleted', revision: 2 });
    const delKey = randomUUID();
    expect((await del(noop, delKey, 2)).json).toMatchObject({ action: 'unchanged', revision: 2, deleted: true, replayed: false });
    expect((await del(noop, delKey, 2)).json).toMatchObject({ action: 'unchanged', revision: 2, deleted: true, replayed: true });
    expect((await put(noop, randomUUID(), 2, body())).json).toMatchObject({ action: 'restored', revision: 3 });
    expect((await ledger(noop)).map((step) => [step.action, step.revisionAfter, step.resultDeleted])).toEqual([
      ['created', 1, false],
      ['unchanged', 1, false],
      ['deleted', 2, true],
      ['unchanged', 2, true],
      ['restored', 3, false],
    ]);
  });

  it('F12 purge authorization: a session setting is not enough; role, retention and a recorded authorization are required (fail closed)', async () => {
    const purge = (annotation: string) => purgeRowSql(annotation);
    // A recent tombstone, with the former setting: refused, and every missing condition is named.
    const recent = await created();
    expect((await del(recent, randomUUID(), 1)).status).toBe(200);
    const recentDetail = await refusedDetail([purge(recent)], 'pia_purge_authorized', purgeSetting);
    expect(recentDetail).toBe('missing: purger-role, retention-90-days, authorization-record');
    // An old tombstone (deleted 91 days ago, through a correct ledger step): retention met, still refused.
    const old = await created();
    await commitSql([
      `UPDATE project_image_annotations SET revision = 2, deleted = true, "deletedAt" = now() - interval '91 days',
         "updatedAt" = now() WHERE id = '${old}'`,
      ledgerStepSql(old, 'deleted', 1, 2, true),
    ]);
    expect(await refusedDetail([purge(old)], 'pia_purge_authorized', purgeSetting)).toBe('missing: purger-role, authorization-record');
    // The authorization record itself can only be written by the purge role.
    await refused(
      [`INSERT INTO project_image_annotation_purge_authorizations ("annotationId", reference, approver) VALUES ('${old}', 'CHG-81-1', 'Dr Synthetic')`],
      'piapa_purger'
    );
    // Evidence must name a reference and an approver (owner fixture, purge-role check off).
    await refused([purgeChecksOff, purgeEvidenceSql(old, '', 'Dr Synthetic'), purgeChecksOn], 'piapa_reference');
    await refused([purgeChecksOff, purgeEvidenceSql(old, 'CHG-81-1', '   '), purgeChecksOn], 'piapa_approver');
    // Even with a (forged) authorization record and the setting, the role is still missing.
    await commitSql([purgeChecksOff, purgeEvidenceSql(old, 'CHG-81-1', 'Dr Synthetic'), purgeChecksOn]);
    expect(await refusedDetail([purge(old)], 'pia_purge_authorized', purgeSetting)).toBe('missing: purger-role');
    // A 'purged' ledger row is refused without the role, and the record is append-only.
    await refused([purgeLedgerSql(old, 2)], 'piam_purge_authorized');
    await refused([`UPDATE project_image_annotation_purge_authorizations SET approver = 'x' WHERE "annotationId" = '${old}'`], 'piapa_append_only');
    await refused([`DELETE FROM project_image_annotation_purge_authorizations WHERE "annotationId" = '${old}'`], 'piapa_append_only');
    // No authorization for an annotation that does not exist (refused before the foreign key).
    await refused(
      [`INSERT INTO project_image_annotation_purge_authorizations ("annotationId", reference, approver) VALUES ('${randomUUID()}', 'CHG-81-2', 'Dr Synthetic')`],
      ['piapa_purger', 'piapa_annotation_fk']
    );
    // Nothing was purged: both tombstones keep their content.
    for (const annotation of [recent, old]) expect(await row(annotation)).toMatchObject({ purged: false, deleted: true });
    expect((await row(old)).representation).not.toBeNull();
    // Finality and one purge only (owner fixture: no purge role exists here).
    await commitSql([purgeChecksOff, purgeRowSql(old), purgeLedgerSql(old, 2), purgeChecksOn]);
    await refused([purge(old)], 'pia_purged_final', purgeSetting);
    await refused([purgeChecksOff, purgeLedgerSql(old, 2), purgeChecksOn], 'piam_purge_once');
    const gone = await unchanged(() => put(old, randomUUID(), 2, body()));
    expect([gone.status, gone.json.code]).toEqual([410, 'ANNOTATION_PURGED']);
  });

  it('F13 live SQL writes: on-image geometry, OD-12 label bounds, the bound image identity and an annotatable image; a tombstone keeps its content', async () => {
    const annotation = await created();
    const valid = rep(1);
    // Each refusal has its correct ledger step: the representation or image is the only defect.
    for (const [patch, constraint] of [
      [{ geometry: { points: [[0, 0], [256.5, 1]] } }, 'pia_geometry_bounds'],
      [{ geometry: { points: [[-0.5, 0], [1, 1]] } }, 'pia_geometry_bounds'],
      [{ geometry: { points: [[0, 0], [1, 300]] } }, 'pia_geometry_bounds'],
      [{ label: { expression: 'x', position: [512.5, 0] } }, 'pia_geometry_bounds'],
      [{ label: { expression: 'x', position: [0, -256.5] } }, 'pia_geometry_bounds'],
      [{ image: { ...valid.image, sopInstanceUid: sop(2) } }, 'pia_image_identity'],
      [{ image: { ...valid.image, sopClassUid: '1.2.840.10008.5.1.4.1.1.2' } }, 'pia_image_identity'],
    ] as const)
      await refused(editSql(annotation, 1, { ...valid, ...patch }), constraint);
    // OD-12 boundary values are accepted (points on the image edge, label one image size outside).
    await commitSql(editSql(annotation, 1, { ...valid, geometry: { points: [[0, 0], [256, 256]] }, label: { expression: 'x', position: [512, -256] } }));
    // Unannotatable images: multiframe, broken, missing metadata (correct sha, UIDs and ledger).
    await refused(insertAnnotationSql(randomUUID(), { image: I_MULTI, n: 4, sha: SHA('4') }), 'pia_image_annotatable');
    await refused(insertAnnotationSql(randomUUID(), { image: I_BROKEN, n: 5, sha: SHA('5') }), 'pia_image_annotatable');
    // (Earlier tests replace I_SWAP's file: its current values are kept and restored.)
    const [saved] = await select(db, 'SELECT "fileSha256", columns, rows, "sopClassUid" FROM patients_images WHERE id = :id', { id: I_SWAP });
    for (const set of ['columns = NULL', 'rows = 0', '"sopClassUid" = NULL']) {
      await db.query(`UPDATE patients_images SET "fileSha256" = :sha, ${set} WHERE id = :id`, { replacements: { sha: SHA('9'), id: I_SWAP } });
      try {
        await refused(insertAnnotationSql(randomUUID(), { image: I_SWAP, n: 9, sha: SHA('9') }), 'pia_image_annotatable');
      } finally {
        await db.query(
          'UPDATE patients_images SET "fileSha256" = :sha, columns = :columns, rows = :rows, "sopClassUid" = :cls WHERE id = :id',
          { replacements: { sha: saved.fileSha256, columns: saved.columns, rows: saved.rows, cls: saved.sopClassUid, id: I_SWAP } }
        );
      }
    }
    // A tombstone transition cannot carry an invalid (or any other) representation past the checks.
    const outside = { ...valid, geometry: { points: [[0, 0], [999, 999]] } };
    await refused(
      [
        `UPDATE project_image_annotations SET revision = 3, deleted = true, "deletedAt" = now(),
           representation = '${JSON.stringify(outside)}'::jsonb, "updatedAt" = now() WHERE id = '${annotation}'`,
        ledgerStepSql(annotation, 'deleted', 2, 3, true),
      ],
      'pia_tombstone_content'
    );
    await refused(
      [
        `UPDATE project_image_annotations SET revision = 3, deleted = true, "deletedAt" = now(),
           "imageFingerprint" = 'v1:${'d'.repeat(64)}', "updatedAt" = now() WHERE id = '${annotation}'`,
        ledgerStepSql(annotation, 'deleted', 2, 3, true),
      ],
      'pia_tombstone_content'
    );
    // A legitimate tombstone is still allowed after the image changed (I10 binds live writes only).
    await db.query('UPDATE patients_images SET "fileSha256" = :sha WHERE id = :id', { replacements: { sha: SHA('c'), id: I1 } });
    try {
      await commitSql([
        `UPDATE project_image_annotations SET revision = 3, deleted = true, "deletedAt" = now(), "updatedAt" = now() WHERE id = '${annotation}'`,
        ledgerStepSql(annotation, 'deleted', 2, 3, true),
      ]);
      expect(await row(annotation)).toMatchObject({ revision: 3, deleted: true });
    } finally {
      await db.query('UPDATE patients_images SET "fileSha256" = :sha WHERE id = :id', { replacements: { sha: SHA('1'), id: I1 } });
    }
  });

  // F14: deterministic interleavings of an original request, its identical retry, and a freeze or snapshot lock.
  const lockWaiters = async () =>
    (
      await select(
        admin,
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
    )[0].n as number;
  const waitFor = async (check: () => Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${label}.`);
  };
  /** Holds the next `count` requests just before their #99 freeze guard (after their first replay lookup). */
  const holdBeforeGuard = (count: number) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    let held = 0;
    const original = db.query.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const spy = jest.spyOn(db, 'query').mockImplementation((async (sql: unknown, ...rest: unknown[]) => {
      if (typeof sql === 'string' && sql.includes('pg_try_advisory_xact_lock_shared') && held < count) {
        held += 1;
        if (held === count) {
          spy.mockRestore();
          reached();
        }
        await gate;
      }
      return original(sql, ...rest);
    }) as never);
    return { arrived, release: () => release(), restore: () => spy.mockRestore() };
  };
  const freeze = () =>
    db.query(
      `INSERT INTO review_freezes (id, scope, reason, "frozenById", "frozenByName", "frozenAt")
       VALUES (:id, 'global', 'synthetic #81 F14 test', 'synthetic', 'Synthetic', now())`,
      { replacements: { id: randomUUID() } }
    );
  const unfreeze = () =>
    db.query(
      `UPDATE review_freezes SET "unfrozenAt" = now(), "unfrozenById" = 'synthetic', "unfrozenByName" = 'Synthetic'
       WHERE "unfrozenAt" IS NULL`
    );
  /** The original request is in flight: past the guard, waiting for the Series row lock held here. */
  const originalInFlight = async (send: () => Promise<Result>) => {
    const hold = await db.transaction();
    await db.query('SELECT id FROM series WHERE id = :id FOR UPDATE', { replacements: { id: SERIES }, transaction: hold });
    const before = await lockWaiters();
    const original = send();
    try {
      await waitFor(async () => (await lockWaiters()) > before, 'the original request to wait for the Series lock');
    } catch (error) {
      await hold.rollback();
      await original.catch(() => undefined);
      throw error;
    }
    return { hold, original };
  };
  /** Bounded wait for held requests, so a failing run ends instead of hanging on its open transactions. */
  const within = <T,>(promise: Promise<T>, label: string) =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), 10_000)),
    ]);

  for (const [method, refusal] of [
    ['PUT', 'freeze'],
    ['PUT', 'snapshot lock'],
    ['DELETE', 'freeze'],
    ['DELETE', 'snapshot lock'],
  ] as const)
    it(`F14 ${method}, ${refusal}: a retry that looked before the original committed is reconciled as its replay, not "not committed"`, async () => {
      const annotation = randomUUID();
      if (method === 'DELETE') expect((await put(annotation, randomUUID(), 0, body())).status).toBe(201);
      const key = randomUUID();
      const send = (o: Opts = {}) => (method === 'PUT' ? put(annotation, key, 0, body(), o) : del(annotation, key, 1, o));
      // 1. The original is in flight.
      const { hold, original } = await originalInFlight(() => send());
      // 2. An identical retry (and another reviewer with the same key) look up the key before the commit.
      const gate = holdBeforeGuard(2);
      const retry = send();
      const impostor = send({ user: 'r2' });
      try {
        await within(gate.arrived, 'the retries to reach the guard');
      } catch (error) {
        gate.release();
        gate.restore();
        await hold.rollback();
        await Promise.allSettled([original, retry, impostor]);
        throw error;
      }
      // 3. The original commits.
      await hold.commit();
      const first = await original;
      expect(first.status).toBe(method === 'PUT' ? 201 : 200);
      expect(first.json.replayed).toBe(false);
      // 4. A freeze or the snapshot lock now refuses the retry at the guard.
      let capture: Transaction | undefined;
      if (refusal === 'freeze') await freeze();
      else {
        capture = await admin.transaction();
        await admin.query('SELECT pg_advisory_xact_lock(:key)', { replacements: { key: REVIEW_FREEZE_LOCK_KEY }, transaction: capture });
      }
      try {
        const before = await state();
        gate.release();
        const [second, other] = await within(Promise.all([retry, impostor]), 'the retries');
        // Reconciled: the committed outcome, replayed; no new write.
        expect(second.status).toBe(first.status);
        expect(second.json).toMatchObject({
          id: annotation, revision: first.json.revision, deleted: first.json.deleted, action: first.json.action, replayed: true,
        });
        // The current authorization and scope checks still apply: another reviewer gets the uniform 404.
        expectNotFound(other);
        // New writes stay refused.
        const fresh = await put(randomUUID(), randomUUID(), 0, body());
        expect([fresh.status, fresh.json.code]).toEqual([409, refusal === 'freeze' ? 'REVIEW_FROZEN' : 'REVIEW_LOCKED']);
        expect(await state()).toBe(before);
      } finally {
        gate.release();
        gate.restore();
        await Promise.allSettled([retry, impostor]);
        if (capture) await capture.rollback();
        else await unfreeze();
      }
    });

  for (const method of ['PUT', 'DELETE'] as const)
    it(`F14 ${method}: a retry refused while the original is still in flight is MUTATION_OUTCOME_UNKNOWN; the kept key then replays`, async () => {
      const annotation = randomUUID();
      if (method === 'DELETE') expect((await put(annotation, randomUUID(), 0, body())).status).toBe(201);
      const key = randomUUID();
      const send = () => (method === 'PUT' ? put(annotation, key, 0, body()) : del(annotation, key, 1));
      const { hold, original } = await originalInFlight(send);
      // A snapshot capture now waits for the exclusive lock behind the original's shared lock.
      const capture = await admin.transaction();
      const waiting = await lockWaiters();
      const exclusive = admin.query('SELECT pg_advisory_xact_lock(:key)', { replacements: { key: REVIEW_FREEZE_LOCK_KEY }, transaction: capture });
      try {
        await waitFor(async () => (await lockWaiters()) > waiting, 'the snapshot capture to wait for the exclusive lock');
        // The retry is refused at the guard while the original may still commit: the outcome is unknown.
        const ledgerBefore = await ledger(annotation);
        const second = await send();
        expect([second.status, second.json.code]).toEqual([409, 'MUTATION_OUTCOME_UNKNOWN']);
        expect(await ledger(annotation)).toEqual(ledgerBefore);
      } finally {
        // Whatever failed: the original commits, then the capture gets and releases its lock.
        await hold.commit();
        await Promise.allSettled([original, exclusive]);
        await capture.rollback();
      }
      const first = await original;
      expect(first.status).toBe(method === 'PUT' ? 201 : 200);
      // The client kept the key: the retry now reconciles to the committed outcome.
      const third = await send();
      expect(third.status).toBe(first.status);
      expect(third.json).toMatchObject({ revision: first.json.revision, action: first.json.action, replayed: true });
      expect((await ledger(annotation)).filter((step) => step.mutationId === key)).toHaveLength(1);
    });

  it("peer and aggregate isolation: no annotation data in project reads or in another reviewer's responses", async () => {
    const annotation = await created({ user: 'r1' }, body(I1, 1, SHA('1'), { label: { expression: 'SYNTHETIC-NOTE-81', position: null } }));
    for (const path of [
      `/projects/${A}/patients`,
      `/projects/${A}/patients/${PATIENT}`,
      `/projects/${A}/patients/${PATIENT}/studies`,
      `/projects/${A}/patients/${PATIENT}/studies/${STUDY}/series`,
      `/projects/${A}/patients/${PATIENT}/series/${SERIES}`,
    ]) {
      for (const user of ['r1', 'r2']) {
        const response = await call('GET', path, {}, undefined, { user });
        expect(response.status).toBe(200);
        expect(response.text).not.toContain(annotation);
        expect(response.text).not.toContain('SYNTHETIC-NOTE-81');
        expect(response.text).not.toMatch(/annotation/i);
      }
    }
    const peer = await list({ user: 'r2' });
    expect(peer.text).not.toContain(annotation);
    expect(peer.text).not.toContain('SYNTHETIC-NOTE-81');
  });

  it('LEGACY / PROJECT_SCOPED isolation: the annotation API is retired (410) in LEGACY mode and writes nothing', async () => {
    const annotation = await created();
    const responses = await unchanged(async () => [
      await list({ legacy: true }),
      await put(annotation, randomUUID(), 1, body(I1, 1, SHA('1'), { style: { colour: '#000000' } }), { legacy: true }),
      await put(randomUUID(), randomUUID(), 0, body(), { legacy: true }),
      await del(annotation, randomUUID(), 1, { legacy: true }),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(410);
      expect(response.json.code).toBe('API_MODE_RETIRED');
    }
  });

  it('patient protection (#99): a patient with project Series cannot be trashed; an annotated image cannot be deleted', async () => {
    await created();
    await refused([`UPDATE patients SET "deletedAt" = now() WHERE id = '${PATIENT}'`], 'patients_project_membership_protect');
    await refused([`DELETE FROM patients_images WHERE id = '${I1}'`], ['pia_series_image_fk', '23503', 'patients_project_membership_protect']);
  });

  // ------------------------------------------------- migration rollback (81.2b)
  describe('migration 202612140000 rollback', () => {
    const withoutAnnotations = () =>
      require('../../db/migrations').migrations.filter((m: { name: string }) => m.name !== ANNOTATION_MIGRATION);

    it('an empty rollback removes exactly its own objects and keeps the #99 schema; it re-applies cleanly', async () => {
      const { s } = await scratch();
      await migrator.migrateUp(s, withoutAnnotations());
      const before99 = await catalog(s);
      expect((await migrator.migrateUp(s)).map(({ name }) => name)).toEqual([ANNOTATION_MIGRATION]);
      expect((await catalog(s)).relations).toEqual(expect.arrayContaining([{ relname: 'project_image_annotations', relkind: 'r' }]));
      expect((await migrator.migrateDown(s)).map(({ name }) => name)).toEqual([ANNOTATION_MIGRATION]);
      expect(await catalog(s)).toEqual(before99);
      expect((await migrator.readExecutedMigrations(s))?.includes(ANNOTATION_MIGRATION)).toBe(false);
      // Re-applies, and the re-applied schema enforces its invariants.
      expect((await migrator.migrateUp(s)).map(({ name }) => name)).toEqual([ANNOTATION_MIGRATION]);
      await seed(s);
      await s.transaction(async (t) => {
        for (const sql of insertAnnotationSql(randomUUID())) await s.query(sql, { transaction: t });
      });
      await expect(s.query('DELETE FROM project_image_annotations')).rejects.toMatchObject({ parent: { constraint: 'pia_no_delete' } });
    });

    it('refuses with any data (live, tombstone, purged) and leaves schema, registry and data unchanged', async () => {
      const { s } = await scratch();
      await migrator.migrateUp(s);
      await seed(s);
      const live = randomUUID();
      await s.transaction(async (t) => {
        for (const sql of insertAnnotationSql(live)) await s.query(sql, { transaction: t });
      });
      const snapshot = async () => ({
        catalog: await catalog(s),
        executed: await migrator.readExecutedMigrations(s),
        rows: await select(s, 'SELECT * FROM project_image_annotations ORDER BY id'),
        ledger: await select(s, 'SELECT * FROM project_image_annotation_mutations ORDER BY id'),
      });
      const expectRefused = async () => {
        const before = await snapshot();
        await expect(migrator.migrateDown(s)).rejects.toThrow(/cannot be reverted: annotation rows or mutation history exist/);
        expect(await snapshot()).toEqual(before);
      };
      await expectRefused(); // live row
      const step = (action: string, before: number, after: number, deleted: boolean, purge = false) =>
        `INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId", "ownerId", "projectId", "seriesId",
           "actorId", action, "revisionBefore", "revisionAfter", "resultDeleted", "requestHash", "responseStatus", "createdAt")
         VALUES ('${live}', ${purge ? 'NULL' : `'${randomUUID()}'`}, 'sub-r1', '${A}', '${SERIES}',
           ${purge ? "'system:purge:SYNTHETIC-TEST'" : "'sub-r1'"}, '${action}', ${before}, ${after}, ${deleted},
           ${purge ? 'NULL' : `'${'e'.repeat(64)}'`}, 200, now())`;
      await s.transaction(async (t) => {
        await s.query(`UPDATE project_image_annotations SET revision = 2, deleted = true, "deletedAt" = now() WHERE id = '${live}'`, { transaction: t });
        await s.query(step('deleted', 1, 2, true), { transaction: t });
      });
      await expectRefused(); // tombstone
      // The purged row: owner fixture (81.2c; a real purge needs the purge role, absent here).
      await s.transaction(async (t) => {
        for (const sql of fixturePurgeSql(live, 2)) await s.query(sql, { transaction: t });
      });
      await expectRefused(); // purged row and its history
    });

    it('is atomic against concurrent writes: a writer that commits first makes it refuse; a writer holding its lock makes it time out unchanged', async () => {
      const { name, s } = await scratch();
      await migrator.migrateUp(s);
      await seed(s);
      const writer = connection(name);
      extraConnections.push(writer);
      const snapshot = async () => ({ catalog: await catalog(s), executed: await migrator.readExecutedMigrations(s) });
      const before = await snapshot();

      // 1. A writer holds its locks; the rollback waits for ACCESS EXCLUSIVE; the writer commits first.
      const t1 = await writer.transaction();
      let settled: Promise<string> | undefined;
      try {
        for (const sql of insertAnnotationSql(randomUUID())) await writer.query(sql, { transaction: t1 });
        settled = migrator.migrateDown(s).then(
          () => 'reverted',
          (e: Error) => e.message
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const [waiting] = await select(
          admin,
          `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = :name AND l.mode = 'AccessExclusiveLock' AND NOT l.granted`,
          { name }
        );
        expect(waiting.n).toBe(1); // the rollback is blocked behind the writer
        await t1.commit();
      } catch (error) {
        await t1.rollback().catch(() => undefined);
        throw error;
      }
      expect(await settled).toMatch(/cannot be reverted: annotation rows or mutation history exist/);
      expect(await snapshot()).toEqual(before);
      expect((await select(s, 'SELECT count(*)::int AS n FROM project_image_annotations'))[0].n).toBe(1);

      // 2. A writer that never releases its lock: the rollback fails on lock_timeout and changes nothing.
      const { s: empty, name: emptyName } = await scratch();
      await migrator.migrateUp(empty);
      const holder = connection(emptyName);
      extraConnections.push(holder);
      const emptyBefore = { catalog: await catalog(empty), executed: await migrator.readExecutedMigrations(empty) };
      const t2 = await holder.transaction();
      try {
        await holder.query('LOCK TABLE project_image_annotation_mutations IN ROW EXCLUSIVE MODE', { transaction: t2 });
        const failure = await migrator.migrateDown(empty).then(() => null, (e: unknown) => e);
        // 55P03 lock_not_available (the server's message is localized; the SQLSTATE is not).
        expect(sqlState(failure)).toBe('55P03');
      } finally {
        await t2.rollback().catch(() => undefined);
      }
      expect({ catalog: await catalog(empty), executed: await migrator.readExecutedMigrations(empty) }).toEqual(emptyBefore);
      // Released: the empty schema now reverts.
      expect((await migrator.migrateDown(empty)).map(({ name: n }) => n)).toEqual([ANNOTATION_MIGRATION]);
    });
  });

  // --------------------------------- diagnosis of the 81.2a full-suite failures
  describe('diagnosis: 81.2a failures reproduced against the unchanged main migration set', () => {
    const mainMigrations = () =>
      require('../../db/migrations').migrations.filter((m: { name: string }) => m.name !== ANNOTATION_MIGRATION);

    it('review rollback tests: main already fails, on the irreversible #99 migration 202612130000', async () => {
      const { s } = await scratch();
      const onMain = mainMigrations();
      await migrator.migrateUp(s, onMain);
      // review.integration.spec.ts expects the first migrateDown to revert 202611300000.
      await expect(migrator.migrateDown(s, onMain)).rejects.toThrow(/202612130000-project-archive-race-hardening.*cannot be reverted/s);
      // With #81 (empty annotation tables) the first step reverts #81; the next fails exactly as on main.
      const { s: branch } = await scratch();
      await migrator.migrateUp(branch);
      expect((await migrator.migrateDown(branch)).map(({ name }) => name)).toEqual([ANNOTATION_MIGRATION]);
      await expect(migrator.migrateDown(branch)).rejects.toThrow(/202612130000-project-archive-race-hardening.*cannot be reverted/s);
    });

    it('legacy model schema assertion: the compared (filtered) schema is identical with and without #81', async () => {
      // The exact filters of migrations.integration.spec.ts "keeps the legacy model schema unchanged…".
      const filtered = async (s: Sequelize) => {
        const migrated = await migrator.readActualSchema(s);
        delete migrated.columns[migrator.migrationsTableName];
        const isProjectTable = (table: string) => table === 'research_projects' || table.startsWith('project_');
        for (const table of Object.keys(migrated.columns)) if (isProjectTable(table)) delete migrated.columns[table];
        migrated.uniqueIndexes = migrated.uniqueIndexes
          .filter(
            ({ table, name }) =>
              table !== migrator.migrationsTableName && !isProjectTable(table) && name !== 'patients_images_series_id_id_unique'
          )
          .sort((a, b) => a.name.localeCompare(b.name));
        migrated.foreignKeys = migrated.foreignKeys
          .filter(({ table, name }) => !isProjectTable(table) && name !== 'dataset_snapshot_items_patient_split_fkey')
          .sort((a, b) => a.name.localeCompare(b.name));
        return migrated;
      };
      const { s: main } = await scratch();
      await migrator.migrateUp(main, mainMigrations());
      const { s: branch } = await scratch();
      await migrator.migrateUp(branch);
      const onMain = await filtered(main);
      expect(await filtered(branch)).toEqual(onMain);
      // The extra table in the 81.2a failure diff is #99's (main), not #81's.
      expect(Object.keys(onMain.columns)).toContain('legacy_dataset_snapshot_attributions');
      expect(onMain.foreignKeys.map(({ name }) => name)).toEqual(
        expect.arrayContaining(['legacy_dataset_snapshot_attributions_project_fk', 'legacy_dataset_snapshot_attributions_snapshot_fk'])
      );
    });
  });
});
