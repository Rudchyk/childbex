/** Internal #101.3E publication coordinator. No HTTP or production placement adapter exists. */
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { QueryTypes, Transaction, type Sequelize } from 'sequelize';
import dicomParser from 'dicom-parser';
import type { Ctx } from '../api/v1/lib/types';
import type { ProjectImportAttributes } from '../db/models/ProjectImport.model';
import { requireProjectAdmin } from './project-access.service';
import { acquireImportLock } from './instance-dedup.service';
import {
  commitImportReceipt,
  type CommittedImportSeries,
} from './project-import-intent.service';
import { resolveStoredFile } from './stored-file';
import {
  patientImageDicomMetadataAttributes,
  readDicomMetadata,
  toPatientImageDicomMetadata,
  type PatientImageDicomMetadata,
} from './dicom.metadata';
import {
  buildSeriesManifests,
  sameManifest,
  StrictImportError,
  type SeriesManifest,
  type StrictInstance,
} from './strict-import/manifest';
import {
  resolveStrictIdentity,
  type ValidatedImportPlan,
} from './strict-import/identity-plan';
import {
  classifyStrictFile,
  hashStableFile,
  insideRoot,
  readStableFile,
} from './strict-import/strict-dicom';

// Shared transaction advisory key used by review.service.
const REVIEW_FREEZE_LOCK_KEY = 4_352_002;

export type PublicationFailureCode =
  | 'AUTHORIZATION'
  | 'INVALID_INTENT'
  | 'EXPIRED_INTENT'
  | 'INACTIVE_PROJECT'
  | 'REVIEW_FROZEN'
  | 'STALE_PLAN'
  | 'IDENTITY_CONFLICT'
  | 'INVALID_PLACEMENT'
  | 'KNOWN_ROLLBACK'
  | 'UNKNOWN_COMMIT_OUTCOME'
  | 'RETRYABLE_INFRASTRUCTURE';

export class PublicationFailure extends Error {
  constructor(readonly code: PublicationFailureCode) {
    super(code);
    this.name = 'PublicationFailure';
  }
}

export interface PlacedImage {
  readonly sopInstanceUid: string;
  /** Canonical stored source, resolved beneath the trusted uploads root. */
  readonly source: string;
  readonly fileSha256: string;
  readonly byteLength: number;
}

/** F must eventually implement this from its durable journal and ownership record. */
export interface PublicationPlacementEvidence {
  readonly uploadId: string;
  readonly projectId: string;
  readonly patientId: string;
  readonly archiveSha256: string;
  readonly archiveSize: number;
  readonly archivePath: string;
  readonly archiveStorageKey: string;
  readonly recoveryId: string;
  readonly skippedFiles: number;
  readonly brokenImages: number;
  readonly manifests: readonly SeriesManifest[];
  readonly files: readonly PlacedImage[];
}

/** No production implementation is installed in E.3B. Synthetic implementations belong in tests. */
export interface PublicationPlacementPort {
  verify(plan: ValidatedImportPlan): Promise<PublicationPlacementEvidence>;
}

export interface PublicationReceipt {
  readonly uploadId: string;
  readonly archiveStorageKey: string;
  readonly importedImages: number;
  readonly reusedImages: number;
  readonly brokenImages: number;
  readonly skippedFiles: number;
  readonly series: readonly CommittedImportSeries[];
  readonly replay: boolean;
}

type Study = { id: string; patientId: string; studyInstanceUid: string };
type Series = { id: string; studyId: string; seriesInstanceUid: string };
type Image = {
  id: string;
  seriesId: string;
  sopInstanceUid: string | null;
  source: string;
};
const fail = (code: PublicationFailureCode): never => {
  throw new PublicationFailure(code);
};
const classify = (error: unknown): PublicationFailure => {
  if (error instanceof PublicationFailure) return error;
  if (error instanceof StrictImportError)
    return new PublicationFailure(
      error.kind === 'RETRYABLE'
        ? 'RETRYABLE_INFRASTRUCTURE'
        : 'IDENTITY_CONFLICT'
    );
  const code = (error as { parent?: { code?: string } })?.parent?.code;
  if (['23503', '23505', '23514'].includes(code ?? ''))
    return new PublicationFailure('IDENTITY_CONFLICT');
  return new PublicationFailure('KNOWN_ROLLBACK');
};
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const imageMetadata = async (
  instance: StrictInstance
): Promise<PatientImageDicomMetadata> => {
  const { bytes } = await readStableFile(
    instance.filePath,
    instance.fileId,
    undefined,
    'STAGED'
  );
  let parsed: ReturnType<typeof readDicomMetadata> | null = null;
  try {
    parsed = readDicomMetadata(dicomParser.parseDicom(bytes), {
      hasFileMeta: bytes.subarray(128, 132).toString('ascii') === 'DICM',
    });
  } catch {
    if (instance.classification === 'USABLE') fail('STALE_PLAN');
  }
  const empty = Object.fromEntries(
    patientImageDicomMetadataAttributes.map((field) => [field, null])
  ) as unknown as PatientImageDicomMetadata;
  let metadata = parsed
    ? toPatientImageDicomMetadata(
        parsed,
        { sha256: instance.fileSha256, size: instance.byteLength },
        null
      )
    : empty;
  const metadataMismatch =
    parsed &&
    (metadata.studyInstanceUid !== instance.studyInstanceUid ||
      metadata.seriesInstanceUid !== instance.seriesInstanceUid ||
      metadata.sopInstanceUid !== instance.sopInstanceUid);
  if (metadataMismatch) {
    if (instance.classification === 'USABLE') fail('STALE_PLAN');
    metadata = empty;
  }
  if (
    instance.classification === 'USABLE' &&
    (!metadata.rows ||
      !metadata.columns ||
      !metadata.pixelSpacing ||
      !metadata.imageOrientationPatient ||
      !metadata.imagePositionPatient)
  )
    fail('STALE_PLAN');
  return {
    ...metadata,
    studyInstanceUid: instance.studyInstanceUid,
    seriesInstanceUid: instance.seriesInstanceUid,
    sopInstanceUid: instance.sopInstanceUid,
    fileSha256: instance.fileSha256,
    fileSize: instance.byteLength,
  };
};
const imageColumns = patientImageDicomMetadataAttributes
  .map((field) => `"${field}"`)
  .join(', ');
const imageValues = patientImageDicomMetadataAttributes
  .map((_, index) => `$${index + 4}`)
  .join(', ');
const imageInsert = `INSERT INTO patients_images
  (id, source, "seriesId", ${imageColumns}, "isBrocken", status, "createdAt", "updatedAt")
  VALUES ($1,$2,$3,${imageValues},$${
  patientImageDicomMetadataAttributes.length + 4
},
    $${
      patientImageDicomMetadataAttributes.length + 5
    },clock_timestamp(),clock_timestamp())`;
const q = <T extends object>(
  db: Sequelize,
  sql: string,
  bind: unknown[],
  transaction: Transaction
) => db.query<T>(sql, { bind, transaction, type: QueryTypes.SELECT });

const assertBinding = (
  row: ProjectImportAttributes,
  plan: ValidatedImportPlan,
  actorId: string
) => {
  if (
    row.sessionVersion !== 3 ||
    row.uploadId !== plan.uploadId ||
    row.projectId !== plan.projectId ||
    row.actorId !== actorId ||
    row.targetKind !== plan.targetKind ||
    row.patientId !== plan.patientId ||
    row.archiveSha256 !== plan.archiveSha256 ||
    Number(row.declaredSize) !== plan.archiveSize ||
    row.archiveExtension !== plan.archiveExtension
  )
    fail('INVALID_INTENT');
};

const readReceipt = async (
  db: Sequelize,
  row: ProjectImportAttributes,
  transaction: Transaction
): Promise<PublicationReceipt> => {
  const series = await q<CommittedImportSeries>(
    db,
    'SELECT "seriesId", disposition, provenance FROM project_import_series WHERE "uploadId" = $1 ORDER BY "seriesId"',
    [row.uploadId],
    transaction
  );
  if (
    row.state !== 'COMMITTED' ||
    !row.archiveStorageKey ||
    row.receiptImportedImages === null ||
    row.receiptReusedImages === null ||
    row.receiptBrokenImages === null ||
    row.receiptSkippedFiles === null ||
    row.receiptSeriesCount !== series.length
  )
    throw new PublicationFailure('INVALID_INTENT');
  return {
    uploadId: row.uploadId,
    archiveStorageKey: row.archiveStorageKey,
    importedImages: row.receiptImportedImages,
    reusedImages: row.receiptReusedImages,
    brokenImages: row.receiptBrokenImages,
    skippedFiles: row.receiptSkippedFiles,
    series,
    replay: true,
  };
};

/** Separate immutable replay path: archived Projects and former expiry do not revoke it. */
const committedReplay = async (
  db: Sequelize,
  plan: ValidatedImportPlan,
  actorId: string
) =>
  db.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED },
    async (transaction) => {
      const [row] = await q<ProjectImportAttributes>(
        db,
        'SELECT * FROM project_imports WHERE "uploadId" = $1',
        [plan.uploadId],
        transaction
      );
      if (!row || row.state !== 'COMMITTED') return null;
      assertBinding(row, plan, actorId);
      const [project] = await q<{ id: string }>(
        db,
        'SELECT id FROM research_projects WHERE id = $1',
        [plan.projectId],
        transaction
      );
      if (!project) fail('AUTHORIZATION');
      return readReceipt(db, row, transaction);
    }
  );

const verifyPlacement = async (
  plan: ValidatedImportPlan,
  evidence: PublicationPlacementEvidence,
  archiveRoot: string,
  uploadsRoot: string
) => {
  if (
    !evidence ||
    evidence.uploadId !== plan.uploadId ||
    evidence.projectId !== plan.projectId ||
    evidence.patientId !== plan.patientId ||
    evidence.archiveSha256 !== plan.archiveSha256 ||
    evidence.archiveSize !== plan.archiveSize ||
    !evidence.archiveStorageKey ||
    !evidence.recoveryId ||
    !Number.isSafeInteger(evidence.skippedFiles) ||
    evidence.skippedFiles < 0 ||
    !Number.isSafeInteger(evidence.brokenImages) ||
    evidence.brokenImages < 0 ||
    !Array.isArray(evidence.manifests) ||
    !Array.isArray(evidence.files) ||
    evidence.manifests.length !== plan.series.length
  )
    fail('INVALID_PLACEMENT');
  const manifests = new Map(
    evidence.manifests.map((item) => [item.seriesInstanceUid, item])
  );
  if (
    manifests.size !== plan.series.length ||
    plan.series.some((item) => {
      const manifest = manifests.get(item.manifest.seriesInstanceUid);
      return !manifest || !sameManifest(item.manifest, manifest);
    })
  )
    fail('INVALID_PLACEMENT');
  const expected = plan.series.flatMap((item) => item.manifest.instances);
  const files = new Map(
    evidence.files.map((item) => [item.sopInstanceUid, item])
  );
  if (
    files.size !== expected.length ||
    evidence.files.length !== expected.length
  )
    fail('INVALID_PLACEMENT');
  for (const item of expected) {
    const file = files.get(item.sopInstanceUid);
    if (
      !file ||
      file.fileSha256 !== item.fileSha256 ||
      file.byteLength !== item.byteLength
    )
      fail('INVALID_PLACEMENT');
  }
  const [realArchiveRoot, realArchive] = await Promise.all([
    realpath(archiveRoot),
    realpath(evidence.archivePath),
  ]);
  if (!insideRoot(realArchiveRoot, realArchive)) fail('INVALID_PLACEMENT');
  const archive = await hashStableFile(realArchive);
  if (
    archive.sha256 !== plan.archiveSha256 ||
    archive.byteLength !== plan.archiveSize
  )
    fail('INVALID_PLACEMENT');
  for (const item of expected) {
    const file = files.get(item.sopInstanceUid);
    if (!file) throw new PublicationFailure('INVALID_PLACEMENT');
    const resolved = await resolveStoredFile(file.source, uploadsRoot);
    if (!resolved.ok) throw new PublicationFailure('INVALID_PLACEMENT');
    const candidate = await classifyStrictFile(resolved.realPath, uploadsRoot);
    if (
      candidate.kind !== 'IMAGE' ||
      candidate.instance.sopInstanceUid !== item.sopInstanceUid ||
      candidate.instance.fileSha256 !== item.fileSha256 ||
      candidate.instance.byteLength !== item.byteLength
    )
      throw new PublicationFailure('INVALID_PLACEMENT');
  }
  return files;
};

/** Caller must keep D's validated workspace alive through this call. */
const executePublication = async (input: {
  ctx: Ctx;
  plan: ValidatedImportPlan;
  db: Sequelize;
  schema: string;
  stagedRoot: string;
  archiveRoot: string;
  uploadsRoot: string;
  placement: PublicationPlacementPort;
}): Promise<PublicationReceipt> => {
  const { db, plan } = input;
  let actor: ReturnType<typeof requireProjectAdmin>;
  try {
    actor = requireProjectAdmin(input.ctx);
  } catch {
    throw new PublicationFailure('AUTHORIZATION');
  }
  if (
    !plan ||
    plan.actorId !== actor.id ||
    !/^[a-z_][a-z0-9_]*$/.test(input.schema)
  )
    fail('AUTHORIZATION');
  const [schema] = await db.query<{ name: string }>(
    'SELECT current_schema() AS name',
    { type: QueryTypes.SELECT }
  );
  if (schema.name !== input.schema) fail('RETRYABLE_INFRASTRUCTURE');
  const replay = await committedReplay(db, plan, actor.id);
  if (replay) return replay;
  if (!input.placement) fail('INVALID_PLACEMENT');

  // Reclassify the live D workspace before taking clinical locks. Never trust a mutable plan alone.
  const staged = [];
  const metadataBySop = new Map<string, PatientImageDicomMetadata>();
  for (const series of plan.series)
    for (const item of series.stagedFiles) {
      const candidate = await classifyStrictFile(
        item.filePath,
        input.stagedRoot
      );
      if (candidate.kind !== 'IMAGE' || !same(candidate.instance, item))
        throw new PublicationFailure('STALE_PLAN');
      staged.push(candidate.instance);
      metadataBySop.set(
        candidate.instance.sopInstanceUid,
        await imageMetadata(candidate.instance)
      );
    }
  const incoming = buildSeriesManifests(staged);
  if (
    incoming.length !== plan.series.length ||
    incoming.some((item) => {
      const old = plan.series.find(
        (series) =>
          series.manifest.seriesInstanceUid === item.manifest.seriesInstanceUid
      );
      return (
        !old ||
        !sameManifest(item.manifest, old.manifest) ||
        item.manifestSha256 !== old.manifestSha256
      );
    })
  )
    fail('STALE_PLAN');
  const evidence = await input.placement.verify(plan);
  if (
    evidence.skippedFiles !==
      plan.diagnostics.nonDicomFiles + plan.diagnostics.excludedDicomdir ||
    evidence.brokenImages !==
      staged.filter((item) => item.classification === 'TRACKABLE_BROKEN').length
  )
    fail('INVALID_PLACEMENT');
  const files = await verifyPlacement(
    plan,
    evidence,
    input.archiveRoot,
    input.uploadsRoot
  );

  const transaction = await db.transaction({
    isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED,
  });
  let receipt: PublicationReceipt;
  try {
    const [freeze] = await q<{ locked: boolean }>(
      db,
      'SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS locked',
      [REVIEW_FREEZE_LOCK_KEY],
      transaction
    );
    if (!freeze.locked) fail('REVIEW_FROZEN');
    const [activeFreeze] = await q<{ id: string }>(
      db,
      'SELECT id FROM review_freezes WHERE scope = \'global\' AND "unfrozenAt" IS NULL LIMIT 1',
      [],
      transaction
    );
    if (activeFreeze) fail('REVIEW_FROZEN');
    const [project] = await q<{ status: string }>(
      db,
      'SELECT status FROM research_projects WHERE id = $1 FOR SHARE',
      [plan.projectId],
      transaction
    );
    if (project?.status !== 'ACTIVE') fail('INACTIVE_PROJECT');
    await acquireImportLock(db, transaction);
    const [intent] = await q<ProjectImportAttributes>(
      db,
      'SELECT * FROM project_imports WHERE "uploadId" = $1 FOR UPDATE',
      [plan.uploadId],
      transaction
    );
    if (!intent) fail('INVALID_INTENT');
    assertBinding(intent, plan, actor.id);
    if (intent.state === 'COMMITTED') {
      const committed = await readReceipt(db, intent, transaction);
      await transaction.commit();
      return committed;
    }
    if (intent.state !== 'HASH_BOUND') fail('INVALID_INTENT');
    const [clock] = await q<{ clock: Date }>(
      db,
      'SELECT clock_timestamp() AS clock',
      [],
      transaction
    );
    if (new Date(clock.clock).getTime() >= new Date(intent.expiresAt).getTime())
      fail('EXPIRED_INTENT');
    const [patient] = await q<{ id: string; deletedAt: Date | null }>(
      db,
      'SELECT id, "deletedAt" FROM patients WHERE id = $1 FOR NO KEY UPDATE',
      [plan.patientId],
      transaction
    );
    if (plan.targetKind === 'NEW' ? !!patient : !patient || !!patient.deletedAt)
      fail('STALE_PLAN');

    const studyUids = [
      ...new Set(incoming.map((item) => item.manifest.studyInstanceUid)),
    ];
    const seriesUids = incoming.map((item) => item.manifest.seriesInstanceUid);
    const sopUids = incoming.flatMap((item) =>
      item.manifest.instances.map((image) => image.sopInstanceUid)
    );
    const studies = await q<Study>(
      db,
      'SELECT id, "patientId", "studyInstanceUid" FROM studies WHERE "studyInstanceUid" = ANY($1::text[]) ORDER BY id',
      [studyUids],
      transaction
    );
    for (const row of studies)
      await q(
        db,
        'SELECT id FROM studies WHERE id = $1 FOR NO KEY UPDATE',
        [row.id],
        transaction
      );
    const series = await q<Series>(
      db,
      'SELECT id, "studyId", "seriesInstanceUid" FROM series WHERE "seriesInstanceUid" = ANY($1::text[]) ORDER BY id',
      [seriesUids],
      transaction
    );
    for (const row of series)
      await q(
        db,
        'SELECT id FROM series WHERE id = $1 FOR UPDATE',
        [row.id],
        transaction
      );
    const imageRows = await q<Image>(
      db,
      `SELECT id, "seriesId", "sopInstanceUid", source FROM patients_images
       WHERE "seriesId" = ANY($1::uuid[]) OR "sopInstanceUid" = ANY($2::text[]) ORDER BY id`,
      [series.map((item) => item.id), sopUids],
      transaction
    );
    for (const row of imageRows)
      await q(
        db,
        'SELECT id FROM patients_images WHERE id = $1 FOR NO KEY UPDATE',
        [row.id],
        transaction
      );

    // The D resolver uses this caller transaction and its post-lock clock: no nested transaction.
    const current = await resolveStrictIdentity(
      db,
      intent,
      actor.id,
      incoming,
      new Date(clock.clock),
      input.uploadsRoot,
      transaction
    );
    if (
      current.length !== plan.series.length ||
      current.some((item) => {
        const old = plan.series.find(
          (series) =>
            series.manifest.seriesInstanceUid ===
            item.manifest.seriesInstanceUid
        );
        return (
          !old ||
          item.disposition !== old.disposition ||
          !sameManifest(item.manifest, old.manifest) ||
          (item.disposition !== 'NEW_SERIES' &&
            old.disposition !== 'NEW_SERIES' &&
            (item.existingSeriesId !== old.existingSeriesId ||
              item.existingStudyId !== old.existingStudyId ||
              !same(item.existingFiles, old.existingFiles)))
        );
      })
    )
      fail('STALE_PLAN');
    for (const item of current)
      if (item.disposition !== 'NEW_SERIES')
        for (const entry of item.manifest.instances) {
          const stored = imageRows.find(
            (row) =>
              row.seriesId === item.existingSeriesId &&
              row.sopInstanceUid === entry.sopInstanceUid
          );
          if (
            !stored ||
            files.get(entry.sopInstanceUid)?.source !== stored.source
          )
            fail('INVALID_PLACEMENT');
        }
    // Recheck F observations while locks are held; no file path from the D workspace is persisted.
    await verifyPlacement(plan, evidence, input.archiveRoot, input.uploadsRoot);
    if (plan.targetKind === 'NEW') {
      if (!intent.newPatientName) fail('INVALID_INTENT');
      await db.query(
        `INSERT INTO patients
        (id, name, slug, notes, "creatorId", "creatorName", "createdAt", "updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp(),clock_timestamp())`,
        {
          bind: [
            plan.patientId,
            intent.newPatientName,
            intent.newPatientSlug || `import-${plan.patientId}`,
            intent.newPatientNotes || '',
            intent.actorId,
            intent.actorName,
          ],
          transaction,
        }
      );
    }
    const studyIds = new Map(
      studies.map((row) => [row.studyInstanceUid, row.id])
    );
    const seriesIds = new Map(
      series.map((row) => [row.seriesInstanceUid, row.id])
    );
    const outcomes: CommittedImportSeries[] = [];
    let importedImages = 0;
    let reusedImages = 0;
    for (const item of current) {
      const studyUid = item.manifest.studyInstanceUid;
      let studyId = studyIds.get(studyUid);
      if (!studyId) {
        studyId = randomUUID();
        const inserted = await q<{ id: string }>(
          db,
          `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
           VALUES ($1,$2,$3,clock_timestamp(),clock_timestamp())
           ON CONFLICT ("studyInstanceUid") DO NOTHING RETURNING id`,
          [studyId, plan.patientId, studyUid],
          transaction
        );
        if (inserted.length !== 1) fail('STALE_PLAN');
        studyIds.set(studyUid, studyId);
      }
      let seriesId = seriesIds.get(item.manifest.seriesInstanceUid);
      if (item.disposition === 'NEW_SERIES') {
        if (seriesId) fail('STALE_PLAN');
        seriesId = randomUUID();
        const inserted = await q<{ id: string }>(
          db,
          `INSERT INTO series (id, "studyId", "seriesInstanceUid", "createdAt", "updatedAt")
           VALUES ($1,$2,$3,clock_timestamp(),clock_timestamp())
           ON CONFLICT ("seriesInstanceUid") DO NOTHING RETURNING id`,
          [seriesId, studyId, item.manifest.seriesInstanceUid],
          transaction
        );
        if (inserted.length !== 1) fail('STALE_PLAN');
        seriesIds.set(item.manifest.seriesInstanceUid, seriesId);
        for (const entry of item.manifest.instances) {
          const placed = files.get(entry.sopInstanceUid);
          const classified = item.stagedFiles.find(
            (file) => file.sopInstanceUid === entry.sopInstanceUid
          );
          if (!placed || !classified)
            throw new PublicationFailure('INVALID_PLACEMENT');
          const metadata = metadataBySop.get(entry.sopInstanceUid);
          if (!metadata) throw new PublicationFailure('STALE_PLAN');
          await db.query(imageInsert, {
            bind: [
              randomUUID(),
              placed.source,
              seriesId,
              ...patientImageDicomMetadataAttributes.map(
                (field) => metadata[field]
              ),
              classified.classification === 'TRACKABLE_BROKEN',
              classified.classification === 'TRACKABLE_BROKEN'
                ? 'broken'
                : 'not_reviewed',
            ],
            transaction,
          });
          importedImages++;
        }
        outcomes.push({
          seriesId,
          disposition: 'CREATED',
          provenance: 'initial',
        });
      } else {
        if (!seriesId || seriesId !== item.existingSeriesId)
          throw new PublicationFailure('STALE_PLAN');
        reusedImages += item.manifest.instances.length;
        outcomes.push(
          item.disposition === 'IDENTICAL_ALREADY_MEMBER'
            ? {
                seriesId,
                disposition: 'REUSED_ALREADY_MEMBER',
                provenance: null,
              }
            : {
                seriesId,
                disposition: 'REUSED_MEMBERSHIP_ADDED',
                provenance: 'archive_add',
              }
        );
      }
    }
    outcomes.sort((a, b) => a.seriesId.localeCompare(b.seriesId));
    for (const item of outcomes)
      if (item.provenance)
        await db.query(
          `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
       VALUES ($1,$2,$3,$4,clock_timestamp(),$5)`,
          {
            bind: [
              plan.projectId,
              item.seriesId,
              intent.actorId,
              intent.actorName,
              item.provenance,
            ],
            transaction,
          }
        );
    const brokenImages = staged.filter(
      (item) => item.classification === 'TRACKABLE_BROKEN'
    ).length;
    const skippedFiles = evidence.skippedFiles;
    await commitImportReceipt(
      {
        uploadId: plan.uploadId,
        archiveSha256: plan.archiveSha256,
        archiveStorageKey: evidence.archiveStorageKey,
        importedImages,
        alreadyImported: reusedImages,
        brokenImages,
        skippedFiles,
        series: outcomes,
      },
      transaction,
      db,
      input.schema
    );
    receipt = {
      uploadId: plan.uploadId,
      archiveStorageKey: evidence.archiveStorageKey,
      importedImages,
      reusedImages,
      brokenImages,
      skippedFiles,
      series: outcomes,
      replay: false,
    };
  } catch (error) {
    try {
      await transaction.rollback();
    } catch {
      fail('UNKNOWN_COMMIT_OUTCOME');
    }
    throw classify(error);
  }
  try {
    await transaction.commit();
  } catch {
    fail('UNKNOWN_COMMIT_OUTCOME');
  }
  return receipt;
};

/** Public modules have no adapter for this internal entry point in E.3B. */
export const publishProjectImportInternal = (
  input: Parameters<typeof executePublication>[0]
) =>
  executePublication(input).catch((error: unknown) => {
    if (error instanceof PublicationFailure) throw error;
    if (error instanceof StrictImportError)
      throw new PublicationFailure(
        error.kind === 'RETRYABLE' ? 'RETRYABLE_INFRASTRUCTURE' : 'STALE_PLAN'
      );
    throw new PublicationFailure('RETRYABLE_INFRASTRUCTURE');
  });
