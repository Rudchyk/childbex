import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { QueryTypes, Transaction, type Sequelize } from 'sequelize';
import type { Ctx } from '../../api/v1/lib/types';
import { sequelize } from '../../db/sequelize';
import type { ProjectImportAttributes } from '../../db/models/ProjectImport.model';
import { requireProjectAdmin } from '../project-access.service';
import {
  archiveLimits,
  extractArchive,
  withUploadWorkspace,
} from '../archive/archive.service';
import { resolveStoredFile } from '../stored-file';
import { uploadRoot } from '../storage-roots';
import type { UploadSessionService } from '../upload-sessions/upload-session.service';
import {
  buildSeriesManifests,
  sameManifest,
  StrictImportError,
  type BuiltSeries,
  type SeriesManifest,
  type StrictInstance,
} from './manifest';
import {
  checkPatientConsistency,
  classifyStrictBytes,
  classifyStrictFile,
  hashStableFile,
  insideRoot,
  readStableFile,
} from './strict-dicom';

type StudyRow = { id: string; patientId: string; studyInstanceUid: string };
type SeriesRow = {
  id: string;
  studyId: string;
  seriesInstanceUid: string;
  patientId: string;
  studyInstanceUid: string;
};
type ImageRow = {
  id: string;
  seriesId: string;
  sopInstanceUid: string | null;
  studyInstanceUid: string | null;
  seriesInstanceUid: string | null;
  source: string;
  fileSha256: string | null;
  fileSize: string | number | null;
};

export interface ExistingFileObservation {
  readonly imageId: string;
  readonly source: string;
  readonly fileId: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export type PlannedSeries =
  | {
      readonly disposition: 'NEW_SERIES';
      readonly manifest: SeriesManifest;
      readonly manifestSha256: string;
      readonly stagedFiles: readonly StrictInstance[];
    }
  | {
      readonly disposition: 'IDENTICAL_ALREADY_MEMBER' | 'IDENTICAL_NOT_MEMBER';
      readonly existingSeriesId: string;
      readonly existingStudyId: string;
      readonly manifest: SeriesManifest;
      readonly manifestSha256: string;
      readonly stagedFiles: readonly StrictInstance[];
      readonly existingFiles: readonly ExistingFileObservation[];
    };

export interface ValidatedImportPlan {
  readonly uploadId: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly targetKind: 'NEW' | 'EXISTING';
  readonly patientId: string;
  readonly archiveSha256: string;
  readonly archiveSize: number;
  readonly archiveExtension: string;
  readonly intentState: 'HASH_BOUND';
  readonly series: readonly PlannedSeries[];
  readonly diagnostics: {
    readonly duplicateFiles: number;
    readonly nonDicomFiles: number;
    readonly excludedDicomdir: number;
    readonly trackableBroken: number;
    readonly missingPatientId: number;
    readonly missingIssuer: number;
    readonly differingNames: boolean;
    readonly undecodablePatientNames: number;
  };
  /** The plan is valid only while its private workspace and observed state exist. */
  readonly revalidateAtPublication: true;
}

/** Hashes the assembled original, never a caller-provided digest or manifest. */
export const verifyArchiveProvenance = async (
  assembledPath: string,
  binding: Pick<ProjectImportAttributes, 'archiveSha256' | 'declaredSize'>
) => {
  let archive: Awaited<ReturnType<typeof hashStableFile>>;
  try {
    archive = await hashStableFile(assembledPath);
  } catch (error) {
    if (error instanceof StrictImportError) throw error;
    throw new StrictImportError('ARCHIVE_UNAVAILABLE', 'RETRYABLE');
  }
  if (
    !binding.archiveSha256 ||
    archive.sha256 !== binding.archiveSha256 ||
    archive.byteLength !== Number(binding.declaredSize)
  )
    throw new StrictImportError('ARCHIVE_BINDING_INVALID');
  return archive;
};

const read = <T extends object>(
  db: Sequelize,
  sql: string,
  bind: unknown[],
  transaction: Transaction
) => db.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });

const verifyExisting = async (
  row: ImageRow,
  series: SeriesRow,
  rootPath: string
): Promise<{
  instance: StrictInstance;
  observation: ExistingFileObservation;
}> => {
  let resolved;
  try {
    resolved = await resolveStoredFile(row.source, rootPath);
  } catch {
    throw new StrictImportError('EXISTING_STORAGE_UNAVAILABLE', 'RETRYABLE');
  }
  if (!resolved.ok)
    throw new StrictImportError(
      'EXISTING_FILE_UNVERIFIABLE',
      'READINESS_REQUIRED'
    );
  const root = await realpath(rootPath);
  if (!insideRoot(root, resolved.realPath))
    throw new StrictImportError('UNSAFE_EXISTING_SOURCE', 'READINESS_REQUIRED');
  let bytes: Buffer;
  let fileId: string;
  let again;
  try {
    ({ bytes, fileId } = await readStableFile(
      resolved.realPath,
      resolved.fileId
    ));
    again = await resolveStoredFile(row.source, rootPath);
  } catch (error) {
    if (error instanceof StrictImportError) throw error;
    throw new StrictImportError('EXISTING_STORAGE_UNAVAILABLE', 'RETRYABLE');
  }
  if (!again.ok || again.fileId !== fileId)
    throw new StrictImportError('EXISTING_FILE_CHANGED', 'RETRYABLE');
  let parsed;
  try {
    parsed = classifyStrictBytes(bytes, resolved.realPath, fileId);
  } catch {
    throw new StrictImportError(
      'EXISTING_IDENTITY_MISMATCH',
      'READINESS_REQUIRED'
    );
  }
  if (parsed.kind !== 'IMAGE')
    throw new StrictImportError(
      'EXISTING_FILE_UNVERIFIABLE',
      'READINESS_REQUIRED'
    );
  const instance = parsed.instance;
  if (
    !row.sopInstanceUid ||
    row.sopInstanceUid !== instance.sopInstanceUid ||
    (row.studyInstanceUid !== null &&
      row.studyInstanceUid !== instance.studyInstanceUid) ||
    (row.seriesInstanceUid !== null &&
      row.seriesInstanceUid !== instance.seriesInstanceUid) ||
    series.studyInstanceUid !== instance.studyInstanceUid ||
    series.seriesInstanceUid !== instance.seriesInstanceUid ||
    (row.fileSha256 !== null && row.fileSha256 !== instance.fileSha256) ||
    (row.fileSize !== null &&
      BigInt(row.fileSize) !== BigInt(instance.byteLength))
  )
    throw new StrictImportError(
      'EXISTING_IDENTITY_MISMATCH',
      'READINESS_REQUIRED'
    );
  return {
    instance,
    observation: {
      imageId: row.id,
      source: row.source,
      fileId,
      sha256: instance.fileSha256,
      byteLength: instance.byteLength,
    },
  };
};

/**
 * Read-only physical resolver. The global inventory boundary is deliberately
 * conservative: every globally stored image must belong to a candidate series
 * and pass actual-byte verification. It never assumes historical readiness
 * from an indexed miss, a migration source file, or a caller-provided flag.
 */
export const resolveStrictIdentity = async (
  db: Sequelize,
  binding: ProjectImportAttributes,
  actorId: string,
  incoming: readonly BuiltSeries[],
  now: Date,
  rootPath = uploadRoot
): Promise<readonly PlannedSeries[]> => {
  if (
    binding.sessionVersion !== 3 ||
    binding.actorId !== actorId ||
    binding.state !== 'HASH_BOUND' ||
    !binding.archiveSha256 ||
    now.getTime() >= new Date(binding.expiresAt).getTime()
  )
    throw new StrictImportError('INTENT_BINDING_INVALID');
  const studyUids = [
    ...new Set(incoming.map((item) => item.manifest.studyInstanceUid)),
  ];
  const seriesUids = incoming.map((item) => item.manifest.seriesInstanceUid);
  const sopUids = incoming.flatMap((item) =>
    item.manifest.instances.map((entry) => entry.sopInstanceUid)
  );
  const observation = await db
    .transaction(
      { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
      async (transaction) => {
        await db.query('SET TRANSACTION READ ONLY', { transaction });
        const [intent] = await read<ProjectImportAttributes>(
          db,
          `SELECT "uploadId", "sessionVersion", "storageId", "projectId", "actorId", "targetKind",
                "patientId", "declaredSize", "archiveExtension", "archiveSha256",
                state, "expiresAt" FROM project_imports WHERE "uploadId" = $1`,
          [binding.uploadId],
          transaction
        );
        if (
          !intent ||
          intent.sessionVersion !== 3 ||
          intent.storageId !== binding.storageId ||
          intent.projectId !== binding.projectId ||
          intent.actorId !== actorId ||
          intent.targetKind !== binding.targetKind ||
          intent.patientId !== binding.patientId ||
          intent.state !== 'HASH_BOUND' ||
          intent.archiveSha256 !== binding.archiveSha256 ||
          Number(intent.declaredSize) !== Number(binding.declaredSize) ||
          intent.archiveExtension !== binding.archiveExtension ||
          now.getTime() >= new Date(intent.expiresAt).getTime()
        )
          throw new StrictImportError('INTENT_BINDING_INVALID');
        const [project] = await read<{ status: string }>(
          db,
          'SELECT status FROM research_projects WHERE id = $1',
          [binding.projectId],
          transaction
        );
        if (project?.status !== 'ACTIVE')
          throw new StrictImportError('PROJECT_NOT_ACTIVE');
        const [patient] = await read<{ id: string; deletedAt: Date | null }>(
          db,
          'SELECT id, "deletedAt" FROM patients WHERE id = $1',
          [binding.patientId],
          transaction
        );
        if (
          binding.targetKind === 'NEW'
            ? !!patient
            : !patient || !!patient.deletedAt
        )
          throw new StrictImportError('PATIENT_TARGET_INVALID');
        if (binding.targetKind === 'EXISTING') {
          const [member] = await read<{ present: boolean }>(
            db,
            `SELECT EXISTS(SELECT 1 FROM project_series ps JOIN series se ON se.id = ps."seriesId"
             JOIN studies st ON st.id = se."studyId"
             WHERE ps."projectId" = $1 AND st."patientId" = $2) AS present`,
            [binding.projectId, binding.patientId],
            transaction
          );
          if (!member?.present)
            throw new StrictImportError('PATIENT_TARGET_INVALID');
        }
        const studies = await read<StudyRow>(
          db,
          'SELECT id, "patientId", "studyInstanceUid" FROM studies WHERE "studyInstanceUid" = ANY($1::text[])',
          [studyUids],
          transaction
        );
        const series = await read<SeriesRow>(
          db,
          `SELECT se.id, se."studyId", se."seriesInstanceUid", st."patientId", st."studyInstanceUid"
         FROM series se JOIN studies st ON st.id = se."studyId"
         WHERE se."seriesInstanceUid" = ANY($1::text[])`,
          [seriesUids],
          transaction
        );
        const images = await read<ImageRow>(
          db,
          `SELECT id, "seriesId", "sopInstanceUid", "studyInstanceUid",
                "seriesInstanceUid", source, "fileSha256", "fileSize"
         FROM patients_images WHERE "seriesId" = ANY($1::uuid[])
           OR "sopInstanceUid" = ANY($2::text[])`,
          [series.map((row) => row.id), sopUids],
          transaction
        );
        const [count] = await read<{ count: string }>(
          db,
          'SELECT count(*)::text AS count FROM patients_images',
          [],
          transaction
        );
        const membership = await read<{ seriesId: string }>(
          db,
          'SELECT "seriesId" FROM project_series WHERE "projectId" = $1 AND "seriesId" = ANY($2::uuid[])',
          [binding.projectId, series.map((row) => row.id)],
          transaction
        );
        return {
          studies,
          series,
          images,
          globalCount: BigInt(count.count),
          memberIds: new Set(membership.map((row) => row.seriesId)),
        };
      }
    )
    .catch((error: unknown) => {
      if (error instanceof StrictImportError) throw error;
      throw new StrictImportError('DATABASE_UNAVAILABLE', 'RETRYABLE');
    });
  for (const study of observation.studies) {
    if (study.patientId !== binding.patientId)
      throw new StrictImportError('STUDY_PATIENT_CONFLICT');
  }
  if (
    new Set(observation.studies.map((row) => row.studyInstanceUid)).size !==
      observation.studies.length ||
    new Set(observation.series.map((row) => row.seriesInstanceUid)).size !==
      observation.series.length
  )
    throw new StrictImportError('AMBIGUOUS_HIERARCHY', 'READINESS_REQUIRED');
  const bySeriesUid = new Map(
    observation.series.map((row) => [row.seriesInstanceUid, row])
  );
  const candidateIds = new Set(observation.series.map((row) => row.id));
  for (const series of observation.series) {
    if (
      series.patientId !== binding.patientId ||
      !studyUids.includes(series.studyInstanceUid)
    )
      throw new StrictImportError('SERIES_HIERARCHY_CONFLICT');
  }
  for (const image of observation.images) {
    if (!candidateIds.has(image.seriesId))
      throw new StrictImportError('SOP_HIERARCHY_CONFLICT');
  }
  // Any unrelated historical image could conceal a duplicate SOP in its
  // actual bytes, even when its indexed SOP column is non-null. No bypass.
  if (observation.globalCount !== BigInt(observation.images.length))
    throw new StrictImportError(
      'HISTORICAL_IDENTITY_READINESS_REQUIRED',
      'READINESS_REQUIRED'
    );
  const result: PlannedSeries[] = [];
  for (const item of incoming) {
    const existing = bySeriesUid.get(item.manifest.seriesInstanceUid);
    const study = observation.studies.find(
      (row) => row.studyInstanceUid === item.manifest.studyInstanceUid
    );
    if (existing && (!study || existing.studyId !== study.id))
      throw new StrictImportError('SERIES_HIERARCHY_CONFLICT');
    if (!existing) {
      if (
        observation.images.some((row) =>
          item.manifest.instances.some(
            (entry) => entry.sopInstanceUid === row.sopInstanceUid
          )
        )
      )
        throw new StrictImportError('SOP_HIERARCHY_CONFLICT');
      result.push({
        disposition: 'NEW_SERIES',
        manifest: item.manifest,
        manifestSha256: item.manifestSha256,
        stagedFiles: item.instances,
      });
      continue;
    }
    const rows = observation.images.filter(
      (row) => row.seriesId === existing.id
    );
    if (!rows.length)
      throw new StrictImportError(
        'EXISTING_SERIES_INCOMPLETE',
        'READINESS_REQUIRED'
      );
    if (
      rows.some((row) => !row.sopInstanceUid) ||
      new Set(rows.map((row) => row.sopInstanceUid)).size !== rows.length
    )
      throw new StrictImportError(
        'AMBIGUOUS_EXISTING_INVENTORY',
        'READINESS_REQUIRED'
      );
    const verified = [];
    for (const row of rows)
      verified.push(await verifyExisting(row, existing, rootPath));
    const all = verified.map(({ instance }) => instance);
    // Existing rows may include broken images; no filtering occurs here.
    const existingManifest = buildSeriesManifests(all);
    if (
      existingManifest.length !== 1 ||
      !sameManifest(item.manifest, existingManifest[0].manifest)
    )
      throw new StrictImportError('IMMUTABLE_SERIES_MISMATCH');
    result.push({
      disposition: observation.memberIds.has(existing.id)
        ? 'IDENTICAL_ALREADY_MEMBER'
        : 'IDENTICAL_NOT_MEMBER',
      existingSeriesId: existing.id,
      existingStudyId: existing.studyId,
      manifest: item.manifest,
      manifestSha256: item.manifestSha256,
      stagedFiles: item.instances,
      existingFiles: verified.map(({ observation: file }) => file),
    });
  }
  return result;
};

/** Trusted internal entry point; no HTTP route or receipt is created in D. */
export const withValidatedProjectImportPlan = async <T>(
  sessions: UploadSessionService,
  ctx: Ctx,
  uploadId: string,
  projectId: string,
  usePlan: (plan: ValidatedImportPlan) => Promise<T>
): Promise<T> => {
  const actor = requireProjectAdmin(ctx);
  const { binding, assembledPath } = await sessions.projectPlanningArchive(
    uploadId,
    actor.id,
    projectId
  );
  if (
    binding.uploadId !== uploadId ||
    binding.projectId !== projectId ||
    binding.actorId !== actor.id
  )
    throw new StrictImportError('INTENT_BINDING_INVALID');
  return withUploadWorkspace(async (workspace) => {
    const archive = await verifyArchiveProvenance(assembledPath, binding);
    const archiveSha256 = archive.sha256;
    const extractedDir = path.join(workspace, 'extracted');
    const extracted = await extractArchive(
      assembledPath,
      `archive${binding.archiveExtension}`,
      extractedDir,
      archiveLimits,
      true
    );
    const images: StrictInstance[] = [];
    const patients = [];
    let nonDicomFiles = 0;
    let excludedDicomdir = 0;
    let trackableBroken = 0;
    for (const file of extracted.files) {
      const candidate = await classifyStrictFile(file, extractedDir);
      if (candidate.kind === 'IMAGE') {
        images.push(candidate.instance);
        patients.push(candidate.patient);
        if (candidate.instance.classification === 'TRACKABLE_BROKEN')
          trackableBroken++;
      } else if (candidate.kind === 'NON_DICOM') nonDicomFiles++;
      else excludedDicomdir++;
    }
    const patientDiagnostics = checkPatientConsistency(patients);
    const manifests = buildSeriesManifests(images);
    const series = await resolveStrictIdentity(
      sequelize,
      binding,
      actor.id,
      manifests,
      new Date()
    );
    // The archive is checked again after extraction, so an observable rewrite
    // cannot substitute different bytes for those used to build the plan.
    const finalArchive = await verifyArchiveProvenance(assembledPath, binding);
    if (
      finalArchive.sha256 !== archiveSha256 ||
      finalArchive.fileId !== archive.fileId ||
      finalArchive.mtimeNs !== archive.mtimeNs ||
      finalArchive.ctimeNs !== archive.ctimeNs ||
      finalArchive.parentCtimeNs !== archive.parentCtimeNs ||
      finalArchive.parentMtimeNs !== archive.parentMtimeNs
    )
      throw new StrictImportError(
        'ARCHIVE_CHANGED_DURING_PLANNING',
        'RETRYABLE'
      );
    const finalBinding = await sessions.projectPlanningArchive(
      uploadId,
      actor.id,
      projectId
    );
    if (
      finalBinding.binding.uploadId !== uploadId ||
      finalBinding.binding.projectId !== projectId ||
      finalBinding.binding.actorId !== actor.id ||
      finalBinding.binding.sessionVersion !== 3 ||
      finalBinding.binding.state !== 'HASH_BOUND' ||
      new Date(finalBinding.binding.expiresAt).getTime() <= Date.now() ||
      finalBinding.assembledPath !== assembledPath ||
      finalBinding.binding.archiveSha256 !== archiveSha256 ||
      finalBinding.binding.storageId !== binding.storageId ||
      finalBinding.binding.declaredSize !== binding.declaredSize ||
      finalBinding.binding.archiveExtension !== binding.archiveExtension ||
      finalBinding.binding.targetKind !== binding.targetKind ||
      finalBinding.binding.patientId !== binding.patientId
    )
      throw new StrictImportError('INTENT_BINDING_INVALID');
    return usePlan({
      uploadId,
      projectId,
      actorId: actor.id,
      targetKind: binding.targetKind,
      patientId: binding.patientId,
      archiveSha256,
      archiveSize: archive.byteLength,
      archiveExtension: binding.archiveExtension,
      intentState: 'HASH_BOUND',
      series,
      diagnostics: {
        duplicateFiles: manifests.reduce(
          (count, item) => count + item.duplicateCount,
          0
        ),
        nonDicomFiles,
        excludedDicomdir,
        trackableBroken,
        ...patientDiagnostics,
      },
      revalidateAtPublication: true,
    });
  });
};
