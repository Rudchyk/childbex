import {
  assertLegacyCleanupTarget,
  assertLegacyDependents,
  assertLegacyScratchTarget,
  assertLegacyServerIdentity,
  assertLegacyWorkerBinding,
  assertSchemaBoundSyncSql,
  openLegacyScratch,
} from './legacy-scratch-schema';

const valid = 'postgres://tester:synthetic@172.24.128.1:5432/childbex_test';
const schema = 'issue101_e3d_review_0123456789abcdef';

describe('legacy scratch runner safety (DB-free)', () => {
  it('requires explicit authorization and the exact database and gateway', () => {
    expect(() =>
      assertLegacyScratchTarget(
        valid,
        undefined,
        '172.24.128.1',
        '172.24.128.1'
      )
    ).toThrow(/authorization/);
    expect(() =>
      assertLegacyScratchTarget(valid, '1', '172.24.128.2', '172.24.128.1')
    ).toThrow(/gateway/);
    for (const value of [
      valid.replace('childbex_test', 'childbex'),
      valid.replace('172.24.128.1', '192.0.2.1'),
      valid.replace(':5432/', ':5433/'),
      `${valid}?host=other`,
      `${valid}#other`,
    ])
      expect(() =>
        assertLegacyScratchTarget(value, '1', '172.24.128.1', '172.24.128.1')
      ).toThrow(/Unsafe/);
    expect(
      assertLegacyScratchTarget(valid, '1', '172.24.128.1', '172.24.128.1')
        .pathname
    ).toBe('/childbex_test');
    expect(
      assertLegacyScratchTarget(
        valid.replace('172.24.128.1', 'localhost'),
        '1',
        '172.24.128.1',
        '172.24.128.1'
      ).hostname
    ).toBe('172.24.128.1');
    for (const host of ['localhost', '127.0.0.1', '[::1]'])
      expect(
        assertLegacyScratchTarget(
          `postgres://tester:synthetic@${host}:5432/childbex_test`,
          '1',
          undefined,
          ''
        ).hostname
      ).toBe(host);
  });

  it('rejects public, non-owned and missing scratch cleanup targets', () => {
    expect(() => assertLegacyCleanupTarget('public', true)).toThrow();
    expect(() => assertLegacyCleanupTarget(schema, false)).toThrow();
    expect(() => assertLegacyCleanupTarget('', true)).toThrow();
    expect(() => assertLegacyCleanupTarget(schema, true)).not.toThrow();
  });

  it('classifies only owned schema objects and their catalog-proven TOAST storage', () => {
    expect(() =>
      assertLegacyDependents(
        [
          { namespace: schema, toastOwned: false, relationOwned: false },
          { namespace: 'pg_toast', toastOwned: true, relationOwned: false },
          { namespace: null, toastOwned: false, relationOwned: true },
        ],
        schema
      )
    ).not.toThrow();
    for (const dependent of [
      { namespace: 'public', toastOwned: false, relationOwned: false },
      { namespace: 'other_scratch', toastOwned: false, relationOwned: false },
      { namespace: 'pg_toast', toastOwned: false, relationOwned: false },
      { namespace: null, toastOwned: false, relationOwned: false },
    ])
      expect(() => assertLegacyDependents([dependent], schema)).toThrow(
        /external or unknown/
      );
  });

  it('rejects a connection or setup identity mismatch before schema creation', () => {
    const valid = {
      db: 'childbex_test',
      version: '17.4',
      port: 5432,
      host: '172.24.128.1',
    };
    expect(() =>
      assertLegacyServerIdentity(valid, valid.host, false, valid.host)
    ).not.toThrow();
    for (const identity of [
      { ...valid, db: 'childbex' },
      { ...valid, version: '17.3' },
      { ...valid, port: 5433 },
      { ...valid, host: '127.0.0.1' },
    ])
      expect(() =>
        assertLegacyServerIdentity(identity, valid.host, false, valid.host)
      ).toThrow(/identity/);
  });

  it('accepts native localhost, IPv4 and IPv6 only when the reported address is local', () => {
    for (const expectedHost of ['localhost', '127.0.0.1', '[::1]']) {
      for (const host of ['127.0.0.1', '::1'])
        expect(() =>
          assertLegacyServerIdentity(
            { db: 'childbex_test', version: '17.4', port: 5432, host },
            expectedHost,
            false,
            ''
          )
        ).not.toThrow();
    }
    expect(() =>
      assertLegacyServerIdentity(
        { db: 'childbex_test', version: '17.4', port: 5432, host: '192.0.2.1' },
        'localhost',
        false,
        ''
      )
    ).toThrow(/identity/);
    expect(() =>
      assertLegacyServerIdentity(
        { db: 'childbex_test', version: '17.4', port: 5432, host: '::1' },
        '127.0.0.1',
        true,
        ''
      )
    ).toThrow(/identity/);
  });

  it('rejects missing or invalid worker search paths', () => {
    for (const binding of [
      { db: 'childbex', schema, path: schema },
      { db: 'childbex_test', schema: null, path: schema },
      { db: 'childbex_test', schema: 'public', path: 'public' },
      { db: 'childbex_test', schema, path: `${schema}, public` },
    ])
      expect(() => assertLegacyWorkerBinding(binding, schema)).toThrow();
    expect(() =>
      assertLegacyWorkerBinding(
        { db: 'childbex_test', schema, path: schema },
        schema
      )
    ).not.toThrow();
  });

  it('fails before any connection when authorization is missing', async () => {
    const previous = process.env.CHILDBEX_TEST_SCRATCH_AUTH;
    delete process.env.CHILDBEX_TEST_SCRATCH_AUTH;
    try {
      await expect(openLegacyScratch(valid, 'review')).rejects.toThrow(
        /authorization/
      );
    } finally {
      if (previous === undefined) delete process.env.CHILDBEX_TEST_SCRATCH_AUTH;
      else process.env.CHILDBEX_TEST_SCRATCH_AUTH = previous;
    }
  });

  it('inspects actual schema-bound Sequelize table, enum and association SQL without connecting', () => {
    const { sequelize } = require('../sequelize');
    const { Patient } = require('../models/Patient.model');
    const { Study } = require('../models/Study.model');
    const { Series } = require('../models/Series.model');
    const { PatientImage } = require('../models/PatientImage.model');
    const {
      PatientImageReviewVote,
    } = require('../models/PatientImageReviewVote.model');
    const generator = sequelize.getQueryInterface().queryGenerator;
    for (const model of [
      Patient,
      Study,
      Series,
      PatientImage,
      PatientImageReviewVote,
    ]) {
      const bound = model.schema(schema);
      const table = bound.getTableName();
      expect(table.schema).toBe(schema);
      const attributes = generator.attributesToSQL(bound.tableAttributes, {
        table,
      });
      const ddl = generator.createTableQuery(table, attributes);
      assertSchemaBoundSyncSql(ddl, schema);
      expect(ddl).toContain(`"${schema}".`);
      if (
        model === Study ||
        model === Series ||
        model === PatientImage ||
        model === PatientImageReviewVote
      )
        expect(ddl).toMatch(/REFERENCES/);
    }
    for (const [model, field] of [
      [PatientImage, 'status'],
      [PatientImageReviewVote, 'vote'],
    ] as const) {
      const bound = model.schema(schema);
      const ddl = generator.pgEnum(
        bound.getTableName(),
        field,
        bound.tableAttributes[field].type
      );
      assertSchemaBoundSyncSql(ddl, schema);
      expect(ddl).toContain(`"${schema}"."enum_`);
    }
    expect(() =>
      assertSchemaBoundSyncSql(
        'DO \'BEGIN CREATE TYPE "public"."bad" AS ENUM (\'x\'); END\';',
        schema
      )
    ).toThrow(/escaped/);
    expect(() =>
      assertSchemaBoundSyncSql('CREATE TABLE public.bad (id int)', schema)
    ).toThrow(/escaped/);
    for (const sql of [
      `SELECT 1; DROP TABLE "${schema}"."patients"`,
      `CREATE TABLE "${schema}"."safe" (id int); DROP TABLE public.patients`,
      `WITH changed AS (DELETE FROM "${schema}"."patients" RETURNING id) SELECT * FROM changed`,
      `DO 'BEGIN CREATE TYPE "${schema}"."enum_safe" AS ENUM(''x''); DROP TABLE public.patients; END'`,
      `CREATE TABLE "${schema}"."safe" (id int) /* hidden write */`,
      `CREATE TABLE "${schema}"."safe" (id int REFERENCES other_schema.patient(id))`,
      `CREATE TABLE "${schema}"."safe" (id int REFERENCES "other_schema"."patient"(id))`,
      `ALTER TABLE "${schema}"."safe" SET SCHEMA public`,
      `ALTER TABLE "${schema}"."safe" OWNER TO postgres`,
      `SELECT set_config('search_path', 'public', false) FROM information_schema.tables WHERE table_schema='${schema}'`,
      `SELECT table_name FROM information_schema.tables WHERE table_schema='${schema}' AND set_config('search_path','public',false) IS NOT NULL`,
      `SHOW search_path`,
    ])
      expect(() => assertSchemaBoundSyncSql(sql, schema)).toThrow(/escaped/);
  });
});
