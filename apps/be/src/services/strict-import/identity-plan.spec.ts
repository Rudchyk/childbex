import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Sequelize } from 'sequelize';
import type { ProjectImportAttributes } from '../../db/models/ProjectImport.model';
import { makeSyntheticDicom } from '../archive/__fixtures__/synthetic';
import { buildSeriesManifests, type BuiltSeries } from './manifest';
import { classifyStrictBytes } from './strict-dicom';
import {
  resolveStrictIdentity,
  verifyArchiveProvenance,
} from './identity-plan';

const projectId = randomUUID();
const patientId = randomUUID();
const studyId = randomUUID();
const seriesId = randomUUID();
const imageId = randomUUID();
const actorId = 'synthetic-actor';
const bytes = makeSyntheticDicom();
const secondBytes = makeSyntheticDicom({ instance: 2 });
const secondParsed = classifyStrictBytes(
  secondBytes,
  '/private/staged-two',
  '1:3'
);
if (secondParsed.kind !== 'IMAGE')
  throw new Error('Synthetic second fixture must be an image');
const parsed = classifyStrictBytes(bytes, '/private/staged', '1:2');
if (parsed.kind !== 'IMAGE')
  throw new Error('Synthetic fixture must be an image');
const incoming = buildSeriesManifests([parsed.instance]);
const manifest = incoming[0].manifest;

const binding = (
  kind: 'NEW' | 'EXISTING' = 'NEW'
): ProjectImportAttributes => ({
  uploadId: randomUUID(),
  sessionVersion: 3,
  storageId: randomUUID(),
  projectId,
  actorId,
  actorName: 'Synthetic Actor',
  targetKind: kind,
  patientId,
  newPatientName: kind === 'NEW' ? 'Synthetic Reserved' : null,
  newPatientSlug: null,
  newPatientNotes: null,
  declaredSize: 100,
  archiveExtension: '.zip',
  archiveSha256: 'a'.repeat(64),
  state: 'HASH_BOUND',
  receiptImportedImages: null,
  receiptReusedImages: null,
  receiptSeriesCount: null,
  receiptBrokenImages: null,
  receiptSkippedFiles: null,
  archiveStorageKey: null,
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 3600_000),
  hashBoundAt: new Date(),
  committedAt: null,
  closedAt: null,
});

interface Fixture {
  existing?: boolean;
  member?: boolean;
  globalCount?: number;
  patientOwner?: string;
  seriesStudyId?: string;
  imageSeriesId?: string;
  imageSop?: string | null;
  storedHash?: string | null;
  storedSize?: number | null;
  storedStudyUid?: string | null;
  fileSource?: string;
  projectStatus?: string;
  intentState?: string;
  patientDeleted?: boolean;
  extraImage?: boolean;
}

const fakeDatabase = (
  intent: ProjectImportAttributes,
  fixture: Fixture = {}
) => {
  const calls: string[] = [];
  const existing = fixture.existing ?? false;
  const row = {
    id: imageId,
    seriesId: fixture.imageSeriesId ?? seriesId,
    sopInstanceUid:
      fixture.imageSop === undefined
        ? manifest.instances[0].sopInstanceUid
        : fixture.imageSop,
    studyInstanceUid:
      fixture.storedStudyUid === undefined
        ? manifest.studyInstanceUid
        : fixture.storedStudyUid,
    seriesInstanceUid: manifest.seriesInstanceUid,
    source: fixture.fileSource ?? `/uploads/synthetic/${imageId}.dcm`,
    fileSha256:
      fixture.storedHash === undefined
        ? manifest.instances[0].fileSha256
        : fixture.storedHash,
    fileSize:
      fixture.storedSize === undefined
        ? manifest.instances[0].byteLength
        : fixture.storedSize,
  };
  const secondRow = {
    ...row,
    id: randomUUID(),
    source: '/uploads/synthetic/second.dcm',
    sopInstanceUid: secondParsed.instance.sopInstanceUid,
    fileSha256: secondParsed.instance.fileSha256,
    fileSize: secondParsed.instance.byteLength,
  };
  const db = {
    transaction: async (
      _options: unknown,
      callback: (tx: object) => Promise<unknown>
    ) => callback({}),
    query: async (sql: string) => {
      calls.push(sql);
      if (sql === 'SET TRANSACTION READ ONLY') return [];
      if (sql.includes('FROM project_imports'))
        return [{ ...intent, state: fixture.intentState ?? intent.state }];
      if (sql.includes('FROM research_projects'))
        return [{ status: fixture.projectStatus ?? 'ACTIVE' }];
      if (sql.includes('FROM patients WHERE'))
        return intent.targetKind === 'NEW'
          ? []
          : [
              {
                id: patientId,
                deletedAt: fixture.patientDeleted ? new Date() : null,
              },
            ];
      if (sql.includes('SELECT EXISTS(SELECT 1 FROM project_series'))
        return [{ present: true }];
      if (sql.includes('FROM studies WHERE'))
        return existing
          ? [
              {
                id: studyId,
                patientId: fixture.patientOwner ?? patientId,
                studyInstanceUid: manifest.studyInstanceUid,
              },
            ]
          : [];
      if (sql.includes('FROM series se JOIN studies'))
        return existing
          ? [
              {
                id: seriesId,
                studyId: fixture.seriesStudyId ?? studyId,
                seriesInstanceUid: manifest.seriesInstanceUid,
                patientId: fixture.patientOwner ?? patientId,
                studyInstanceUid: manifest.studyInstanceUid,
              },
            ]
          : [];
      if (sql.includes('FROM patients_images WHERE'))
        return existing ? (fixture.extraImage ? [row, secondRow] : [row]) : [];
      if (sql.includes('count(*)::text AS count FROM patients_images'))
        return [
          {
            count: String(
              fixture.globalCount ??
                (existing ? (fixture.extraImage ? 2 : 1) : 0)
            ),
          },
        ];
      if (sql.includes('FROM project_series WHERE'))
        return fixture.member ? [{ seriesId }] : [];
      throw new Error(`Unexpected read-only query: ${sql}`);
    },
  } as unknown as Sequelize;
  return { db, calls };
};

describe('strict identity resolver without a database connection', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'childbex-strict-plan-'));
    await mkdir(path.join(root, 'synthetic'));
    await writeFile(path.join(root, 'synthetic', `${imageId}.dcm`), bytes);
    await writeFile(path.join(root, 'synthetic', 'second.dcm'), secondBytes);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('classifies a database outage as retryable, never as physical absence', async () => {
    const offline = {
      transaction: async () => {
        throw new Error('synthetic connection failure');
      },
    } as unknown as Sequelize;
    await expect(
      resolveStrictIdentity(
        offline,
        binding(),
        actorId,
        incoming,
        new Date(),
        root
      )
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      kind: 'RETRYABLE',
    });
  });

  it('rejects a trashed EXISTING patient even if a stale membership appears visible', async () => {
    const intent = binding('EXISTING');
    const { db } = fakeDatabase(intent, { patientDeleted: true, member: true });
    await expect(
      resolveStrictIdentity(db, intent, actorId, incoming, new Date(), root)
    ).rejects.toThrow('PATIENT_TARGET_INVALID');
  });

  it('returns NEW_SERIES only with a complete global absence observation and no writes', async () => {
    const intent = binding();
    const { db, calls } = fakeDatabase(intent);
    const result = await resolveStrictIdentity(
      db,
      intent,
      actorId,
      incoming,
      new Date(),
      root
    );
    expect(result.map((series) => series.disposition)).toEqual(['NEW_SERIES']);
    expect(calls.some((sql) => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(
      false
    );
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { globalCount: 1 }).db,
        intent,
        actorId,
        incoming,
        new Date(),
        root
      )
    ).rejects.toThrow('HISTORICAL_IDENTITY_READINESS_REQUIRED');
  });

  it('binds archive provenance to actual bytes and declared length', async () => {
    const file = path.join(root, 'synthetic-archive.bin');
    const payload = Buffer.from('synthetic archive bytes');
    await writeFile(file, payload);
    const digest = createHash('sha256').update(payload).digest('hex');
    await expect(
      verifyArchiveProvenance(file, {
        archiveSha256: digest,
        declaredSize: payload.length,
      })
    ).resolves.toMatchObject({ sha256: digest });
    await expect(
      verifyArchiveProvenance(file, {
        archiveSha256: '0'.repeat(64),
        declaredSize: payload.length,
      })
    ).rejects.toThrow('ARCHIVE_BINDING_INVALID');
    await expect(
      verifyArchiveProvenance(file, {
        archiveSha256: digest,
        declaredSize: payload.length + 1,
      })
    ).rejects.toThrow('ARCHIVE_BINDING_INVALID');
  });

  it('verifies every existing byte and classifies membership without changing the DB', async () => {
    const intent = binding('EXISTING');
    const member = fakeDatabase(intent, { existing: true, member: true });
    const joined = await resolveStrictIdentity(
      member.db,
      intent,
      actorId,
      incoming,
      new Date(),
      root
    );
    expect(joined[0]).toMatchObject({
      disposition: 'IDENTICAL_ALREADY_MEMBER',
      existingSeriesId: seriesId,
    });
    const outside = fakeDatabase(intent, { existing: true });
    const attach = await resolveStrictIdentity(
      outside.db,
      intent,
      actorId,
      incoming,
      new Date(),
      root
    );
    expect(attach[0]).toMatchObject({
      disposition: 'IDENTICAL_NOT_MEMBER',
      existingSeriesId: seriesId,
    });
    expect(
      member.calls.some((sql) => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql))
    ).toBe(false);
  });

  it.each([
    [
      'cross-patient Study',
      { patientOwner: randomUUID() },
      'STUDY_PATIENT_CONFLICT',
    ],
    [
      'cross-study Series',
      { seriesStudyId: randomUUID() },
      'SERIES_HIERARCHY_CONFLICT',
    ],
    [
      'cross-series SOP',
      { imageSeriesId: randomUUID() },
      'SOP_HIERARCHY_CONFLICT',
    ],
    [
      'hidden historical row',
      { globalCount: 2 },
      'HISTORICAL_IDENTITY_READINESS_REQUIRED',
    ],
    ['missing SOP', { imageSop: null }, 'AMBIGUOUS_EXISTING_INVENTORY'],
    [
      'wrong stored hash',
      { storedHash: 'b'.repeat(64) },
      'EXISTING_IDENTITY_MISMATCH',
    ],
    ['wrong stored size', { storedSize: 1 }, 'EXISTING_IDENTITY_MISMATCH'],
    [
      'wrong denormalized UID',
      { storedStudyUid: '2.25.999' },
      'EXISTING_IDENTITY_MISMATCH',
    ],
    [
      'unsafe source',
      { fileSource: '/uploads/../../outside' },
      'EXISTING_FILE_UNVERIFIABLE',
    ],
    [
      'missing file',
      { fileSource: '/uploads/synthetic/missing.dcm' },
      'EXISTING_FILE_UNVERIFIABLE',
    ],
  ] as const)('rejects %s', async (_name, fixture, code) => {
    const intent = binding('EXISTING');
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { existing: true, ...fixture }).db,
        intent,
        actorId,
        incoming,
        new Date(),
        root
      )
    ).rejects.toThrow(code);
  });

  it('requires the exact durable actor, state, project activity and expiry boundary', async () => {
    const intent = binding();
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent).db,
        intent,
        'other',
        incoming,
        new Date(),
        root
      )
    ).rejects.toThrow('INTENT_BINDING_INVALID');
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { intentState: 'CANCELLED' }).db,
        intent,
        actorId,
        incoming,
        new Date(),
        root
      )
    ).rejects.toThrow('INTENT_BINDING_INVALID');
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { projectStatus: 'ARCHIVED' }).db,
        intent,
        actorId,
        incoming,
        new Date(),
        root
      )
    ).rejects.toThrow('PROJECT_NOT_ACTIVE');
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent).db,
        { ...intent, expiresAt: new Date(1000) },
        actorId,
        incoming,
        new Date(1000),
        root
      )
    ).rejects.toThrow('INTENT_BINDING_INVALID');
  });

  it('rejects a partial existing Series and any changed-byte or extra-instance manifest', async () => {
    const intent = binding('EXISTING');
    const extra = classifyStrictBytes(
      makeSyntheticDicom({ instance: 2 }),
      '/private/extra',
      '1:3'
    );
    if (extra.kind !== 'IMAGE') throw new Error('Synthetic extra must parse');
    const superset: readonly BuiltSeries[] = buildSeriesManifests([
      parsed.instance,
      extra.instance,
    ]);
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { existing: true }).db,
        intent,
        actorId,
        superset,
        new Date(),
        root
      )
    ).rejects.toThrow('IMMUTABLE_SERIES_MISMATCH');
    const changed = buildSeriesManifests([
      { ...parsed.instance, fileSha256: 'f'.repeat(64) },
    ]);
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { existing: true }).db,
        intent,
        actorId,
        changed,
        new Date(),
        root
      )
    ).rejects.toThrow('IMMUTABLE_SERIES_MISMATCH');
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { existing: true, extraImage: true }).db,
        intent,
        actorId,
        incoming,
        new Date(),
        root
      )
    ).rejects.toThrow('IMMUTABLE_SERIES_MISMATCH');
    const third = classifyStrictBytes(
      makeSyntheticDicom({ instance: 3 }),
      '/private/third',
      '1:4'
    );
    if (third.kind !== 'IMAGE')
      throw new Error('Synthetic third fixture must parse');
    const changedSet = buildSeriesManifests([parsed.instance, third.instance]);
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { existing: true, extraImage: true }).db,
        intent,
        actorId,
        changedSet,
        new Date(),
        root
      )
    ).rejects.toThrow('IMMUTABLE_SERIES_MISMATCH');
  });

  it('rejects changed actual bytes despite an unchanged stored SHA', async () => {
    const intent = binding('EXISTING');
    const file = path.join(root, 'synthetic', `${imageId}.dcm`);
    const altered = Buffer.from(bytes);
    altered[altered.length - 1] ^= 1;
    await writeFile(file, altered);
    try {
      await expect(
        resolveStrictIdentity(
          fakeDatabase(intent, { existing: true }).db,
          intent,
          actorId,
          incoming,
          new Date(),
          root
        )
      ).rejects.toThrow('EXISTING_IDENTITY_MISMATCH');
    } finally {
      await writeFile(file, bytes);
    }
  });

  it('never returns a partial multi-series plan after a later conflict', async () => {
    const intent = binding('EXISTING');
    const newSeries = {
      ...parsed.instance,
      seriesInstanceUid: '2.25.1',
      sopInstanceUid: '2.25.100',
    };
    const conflictingExisting = {
      ...parsed.instance,
      fileSha256: 'f'.repeat(64),
    };
    const multi = buildSeriesManifests([newSeries, conflictingExisting]);
    expect(multi[0].manifest.seriesInstanceUid).toBe('2.25.1');
    await expect(
      resolveStrictIdentity(
        fakeDatabase(intent, { existing: true }).db,
        intent,
        actorId,
        multi,
        new Date(),
        root
      )
    ).rejects.toThrow('IMMUTABLE_SERIES_MISMATCH');
  });
});
