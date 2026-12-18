/**
 * Issue #81 Phase 81.2a: project-scoped, owner-only DICOM annotations
 * (DESIGN-81.md §4–§7, DECISIONS-81.md OD-1…OD-18).
 *
 * Authorization and scope are #99's, reused, never copied:
 * - reads: `requireProjectClinicalReviewer` (doctor/principle from the realm
 *   or the ChildBEx client, never a dashboard admin) + `withProjectRead` +
 *   `projectSeriesChain` (active project, member Series, active patient);
 * - writes: `withProjectMutation` (review-freeze lock, then project SHARE,
 *   patient/Study SHARE, physical Series UPDATE, membership), then this
 *   module's rows in the #99 lock order: annotation row FOR UPDATE, image
 *   row FOR SHARE.
 *
 * Every "not yours / not here / does not exist" answer is the same 404 (F6).
 * A replay answers what the request applied plus the row now (F2). Writes
 * are bound to the image's current file SHA-256 (F1); kind never changes
 * (F10). The ledger keeps a request digest, never content (F5).
 */
import { QueryTypes, UniqueConstraintError, type Transaction } from 'sequelize';
import type {
  ProjectAnnotationPutBody,
  ProjectAnnotationView,
  ProjectAnnotationWriteResponse,
} from '@libs/schemas';
import { sequelize } from '../../db/sequelize';
import type { Ctx } from '../../api/v1/lib/types';
import {
  projectSeriesChain,
  requireProjectClinicalReviewer,
  withProjectRead,
} from '../project-access.service';
import {
  withProjectMutation,
  type ProjectWriteContext,
} from '../project-review.service';
import { REVIEW_FREEZE_LOCK_KEY, ReviewError } from '../review.service';
import {
  canonicalJson,
  requestHash,
  validateRepresentation,
} from './annotation-representation';

export type AnnotationErrorCode =
  | 'NOT_FOUND'
  | 'MUTATION_ID_REUSED'
  | 'REVISION_CONFLICT'
  | 'IMAGE_VERSION_MISMATCH'
  | 'IMAGE_CHANGED'
  | 'IMAGE_BINDING_IMMUTABLE'
  | 'ANNOTATION_KIND_IMMUTABLE'
  | 'ANNOTATION_PURGED'
  | 'IMAGE_NOT_ANNOTATABLE'
  | 'IMAGE_IDENTITY_MISMATCH'
  | 'MUTATION_OUTCOME_UNKNOWN'
  | `INVALID_ANNOTATION:${string}`;

/**
 * A refusal. Every code except NOT_FOUND and MUTATION_OUTCOME_UNKNOWN proves
 * that nothing was committed. MUTATION_OUTCOME_UNKNOWN (409, 81.2c F14): this
 * request was refused, but an earlier request with the same key may still be
 * in flight; the client keeps the key and retries it unchanged.
 */
export class AnnotationError extends Error {
  constructor(
    readonly status: 404 | 409 | 410 | 422,
    readonly code: AnnotationErrorCode,
    readonly current?: ProjectAnnotationView
  ) {
    super(code);
    this.name = 'AnnotationError';
  }
}

const notFound = () => new AnnotationError(404, 'NOT_FOUND');

export type AnnotationReadScope = Omit<ProjectWriteContext, 'studyId'>;

interface AnnotationRow {
  id: string;
  projectId: string;
  seriesId: string;
  patientImageId: string;
  ownerId: string;
  imageSha256: string;
  revision: number;
  deleted: boolean;
  purged: boolean;
  kind: string;
  representation: unknown;
  imageFingerprint: string;
  calibrationBasis: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface LedgerRow {
  ownerId: string;
  projectId: string;
  seriesId: string;
  action: ProjectAnnotationWriteResponse['action'];
  revisionAfter: number;
  resultDeleted: boolean;
  requestHash: string;
  responseStatus: number;
}

interface ImageRow {
  isBrocken: boolean;
  sopInstanceUid: string | null;
  sopClassUid: string | null;
  rows: number | null;
  columns: number | null;
  numberOfFrames: number | null;
  fileSha256: string | null;
}

export interface AnnotationWriteResult {
  status: 200 | 201;
  body: ProjectAnnotationWriteResponse;
}

const select = <T extends object>(
  sql: string,
  replacements: Record<string, unknown>,
  transaction: Transaction
) =>
  sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction });

const view = (row: AnnotationRow): ProjectAnnotationView => ({
  id: row.id,
  revision: row.revision,
  deleted: row.deleted,
  purged: row.purged,
  patientImageId: row.patientImageId,
  imageSha256: row.imageSha256,
  imageFingerprint: row.imageFingerprint,
  calibrationBasis: row.calibrationBasis,
  representation: row.deleted ? null : row.representation,
  createdAt: new Date(row.createdAt).toISOString(),
  updatedAt: new Date(row.updatedAt).toISOString(),
});

const readRow = async (id: string, transaction: Transaction, lock = false) =>
  (
    await select<AnnotationRow>(
      `SELECT * FROM project_image_annotations WHERE id = :id${lock ? ' FOR UPDATE' : ''}`,
      { id },
      transaction
    )
  )[0];

const isOwn = (
  row: AnnotationRow,
  owner: string,
  scope: AnnotationReadScope
) =>
  row.ownerId === owner &&
  row.projectId === scope.projectId &&
  row.seriesId === scope.seriesId;

/**
 * The recorded outcome of (annotationId, Idempotency-Key), if any. A key is the
 * caller's only if its ledger row is theirs AND in this scope; otherwise the
 * same 404 as an unknown id (F6). Same digest: the replay (F2).
 */
const findReplay = async (
  transaction: Transaction,
  annotationId: string,
  mutationId: string,
  owner: string,
  scope: AnnotationReadScope,
  hash: string
): Promise<AnnotationWriteResult | null> => {
  const [prior] = await select<LedgerRow>(
    `SELECT "ownerId", "projectId", "seriesId", action, "revisionAfter",
            "resultDeleted", "requestHash", "responseStatus"
     FROM project_image_annotation_mutations
     WHERE "annotationId" = :annotationId AND "mutationId" = :mutationId`,
    { annotationId, mutationId },
    transaction
  );
  if (!prior) return null;
  if (
    prior.ownerId !== owner ||
    prior.projectId !== scope.projectId ||
    prior.seriesId !== scope.seriesId
  )
    throw notFound();
  if (prior.requestHash !== hash)
    throw new AnnotationError(422, 'MUTATION_ID_REUSED');
  const row = await readRow(annotationId, transaction);
  return {
    status: prior.responseStatus === 201 ? 201 : 200,
    body: {
      id: annotationId,
      revision: prior.revisionAfter,
      deleted: prior.resultDeleted,
      action: prior.action,
      replayed: true,
      current: view(row),
    },
  };
};

/** Replays are answered before the freeze gate (a committed request can always be reconciled). */
const replayBeforeMutation = (
  scope: ProjectWriteContext,
  annotationId: string,
  mutationId: string,
  owner: string,
  hash: string
) =>
  withProjectRead(async (transaction) => {
    const chain = await projectSeriesChain(
      scope.projectId,
      scope.patientId,
      scope.seriesId,
      transaction
    );
    if (chain.studyId !== scope.studyId) throw notFound();
    return findReplay(transaction, annotationId, mutationId, owner, scope, hash);
  });

/**
 * True while another transaction holds the review-mutation lock in shared
 * mode, i.e. a guarded clinical write (possibly an earlier request with this
 * key) is between its freeze check and its commit. Read outside any
 * transaction and before the ledger is read again: a writer that is not seen
 * here has already ended, so a fresh snapshot taken afterwards sees its rows.
 */
const reviewWritersInFlight = async () => {
  const [{ inFlight }] = await sequelize.query<{ inFlight: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
       WHERE l.locktype = 'advisory' AND d.datname = current_database()
         AND l.classid::bigint = (:key::bigint >> 32)
         AND l.objid::bigint = (:key::bigint & 4294967295)
         AND l.objsubid = 1 AND l.mode = 'ShareLock' AND l.granted
         AND l.pid <> pg_backend_pid()
     ) AS "inFlight"`,
    { replacements: { key: REVIEW_FREEZE_LOCK_KEY }, type: QueryTypes.SELECT }
  );
  return inFlight;
};

/**
 * 81.2c (F14). The #99 guard refused this request (REVIEW_FROZEN /
 * REVIEW_LOCKED) after its first replay lookup. A request with the same key
 * may have committed since, or may still be in flight. Reconcile, with the
 * current authorization and scope checks and without any write:
 * - committed: answer its replay (never "not committed");
 * - a guarded write may still commit: MUTATION_OUTCOME_UNKNOWN (keep the key);
 * - otherwise the refusal stands: nothing with this key was or will be
 *   committed by a request that had reached the guard.
 */
const reconcileRefusal = async (
  error: unknown,
  scope: ProjectWriteContext,
  annotationId: string,
  mutationId: string,
  owner: string,
  hash: string
): Promise<AnnotationWriteResult> => {
  if (
    !(error instanceof ReviewError) ||
    (error.code !== 'REVIEW_FROZEN' && error.code !== 'REVIEW_LOCKED')
  )
    throw error;
  const inFlight = await reviewWritersInFlight();
  const replay = await replayBeforeMutation(scope, annotationId, mutationId, owner, hash);
  if (replay) return replay;
  if (inFlight) throw new AnnotationError(409, 'MUTATION_OUTCOME_UNKNOWN');
  throw error;
};

const appendLedger = (
  transaction: Transaction,
  row: { id: string; ownerId: string; projectId: string; seriesId: string },
  entry: {
    mutationId: string;
    action: ProjectAnnotationWriteResponse['action'];
    revisionBefore: number;
    revisionAfter: number;
    resultDeleted: boolean;
    hash: string;
    status: 200 | 201;
  }
) =>
  sequelize.query(
    `INSERT INTO project_image_annotation_mutations ("annotationId", "mutationId",
       "ownerId", "projectId", "seriesId", "actorId", action, "revisionBefore",
       "revisionAfter", "resultDeleted", "requestHash", "responseStatus", "createdAt")
     VALUES (:annotationId, :mutationId, :ownerId, :projectId, :seriesId, :ownerId,
       :action, :revisionBefore, :revisionAfter, :resultDeleted, :hash, :status, now())`,
    {
      replacements: {
        annotationId: row.id,
        ownerId: row.ownerId,
        projectId: row.projectId,
        seriesId: row.seriesId,
        ...entry,
      },
      transaction,
    }
  );

const applied = async (
  transaction: Transaction,
  id: string,
  status: 200 | 201,
  action: ProjectAnnotationWriteResponse['action']
): Promise<AnnotationWriteResult> => {
  const row = await readRow(id, transaction);
  return {
    status,
    body: {
      id,
      revision: row.revision,
      deleted: row.deleted,
      action,
      replayed: false,
      current: view(row),
    },
  };
};

/** The caller's own live annotations of a member Series in an active project. */
export const listAnnotations = (ctx: Ctx, scope: AnnotationReadScope) => {
  const reviewer = requireProjectClinicalReviewer(ctx);
  return withProjectRead(async (transaction) => {
    await projectSeriesChain(
      scope.projectId,
      scope.patientId,
      scope.seriesId,
      transaction
    );
    const rows = await select<AnnotationRow & { imageChanged: boolean }>(
      `SELECT a.*, (i."fileSha256" IS DISTINCT FROM a."imageSha256") AS "imageChanged"
       FROM project_image_annotations a
       JOIN patients_images i ON i.id = a."patientImageId"
       WHERE a."projectId" = :projectId AND a."seriesId" = :seriesId
         AND a."ownerId" = :owner AND NOT a.deleted
       ORDER BY a."createdAt", a.id`,
      { projectId: scope.projectId, seriesId: scope.seriesId, owner: reviewer.id },
      transaction
    );
    return {
      items: rows.map((row) => ({ ...view(row), imageChanged: row.imageChanged })),
    };
  });
};

/** Create (expected revision 0), update, or restore a tombstone of one own annotation. */
export const putAnnotation = async (
  ctx: Ctx,
  scope: ProjectWriteContext,
  annotationId: string,
  mutationId: string,
  expectedRevision: number,
  body: ProjectAnnotationPutBody
): Promise<AnnotationWriteResult> => {
  const owner = requireProjectClinicalReviewer(ctx).id;
  const calibrationBasis = body.calibrationBasis ?? null;
  const hash = requestHash({
    op: 'put',
    expectedRevision,
    patientImageId: body.patientImageId,
    imageSha256: body.imageSha256,
    imageFingerprint: body.imageFingerprint,
    calibrationBasis,
    representation: body.representation,
  });
  const early = await replayBeforeMutation(scope, annotationId, mutationId, owner, hash);
  if (early) return early;
  try {
    return await withProjectMutation(ctx, scope, async (transaction, reviewer) => {
      if (reviewer.id !== owner) throw notFound();
      const replay = await findReplay(transaction, annotationId, mutationId, owner, scope, hash);
      if (replay) return replay;
      const row = await readRow(annotationId, transaction, true);
      if (row && !isOwn(row, owner, scope)) throw notFound();
      if (!row && expectedRevision !== 0) throw notFound();
      if (row?.purged) throw new AnnotationError(410, 'ANNOTATION_PURGED');
      const [image] = await select<ImageRow>(
        `SELECT "isBrocken", "sopInstanceUid", "sopClassUid", rows, columns,
                "numberOfFrames", "fileSha256"
         FROM patients_images WHERE id = :imageId AND "seriesId" = :seriesId FOR SHARE`,
        { imageId: body.patientImageId, seriesId: scope.seriesId },
        transaction
      );
      if (!image) throw notFound();
      if (row && row.patientImageId !== body.patientImageId)
        throw new AnnotationError(409, 'IMAGE_BINDING_IMMUTABLE');
      if (
        image.isBrocken ||
        !image.sopInstanceUid ||
        !image.sopClassUid ||
        !image.rows ||
        !image.columns ||
        !image.fileSha256 ||
        !/^[0-9a-f]{64}$/.test(image.fileSha256) ||
        (image.numberOfFrames !== null && image.numberOfFrames !== 1)
      )
        throw new AnnotationError(422, 'IMAGE_NOT_ANNOTATABLE');
      // F1: the bytes the client drew on are the file stored now…
      if (body.imageSha256 !== image.fileSha256)
        throw new AnnotationError(409, 'IMAGE_VERSION_MISMATCH');
      // …and the file this annotation is bound to (never re-bound).
      if (row && row.imageSha256 !== image.fileSha256)
        throw new AnnotationError(409, 'IMAGE_CHANGED');
      const valid = validateRepresentation(body.representation, {
        rows: image.rows,
        columns: image.columns,
      });
      if (!valid.ok)
        throw new AnnotationError(422, `INVALID_ANNOTATION:${valid.code}`);
      const rep = valid.value;
      if (
        rep.image.sopInstanceUid !== image.sopInstanceUid ||
        rep.image.sopClassUid !== image.sopClassUid
      )
        throw new AnnotationError(422, 'IMAGE_IDENTITY_MISMATCH');
      // F10: an annotation's kind never changes (also enforced by trigger I1).
      if (row && row.kind !== rep.kind)
        throw new AnnotationError(409, 'ANNOTATION_KIND_IMMUTABLE');

      if (!row) {
        try {
          await sequelize.query(
            `INSERT INTO project_image_annotations (id, "projectId", "seriesId",
               "patientImageId", "ownerId", "imageSha256", revision, deleted, purged,
               "schemaVersion", kind, representation, "imageFingerprint",
               "calibrationBasis", "createdAt", "updatedAt")
             VALUES (:id, :projectId, :seriesId, :imageId, :owner, :sha, 1, false, false,
               1, :kind, CAST(:representation AS jsonb), :fingerprint, :calibrationBasis,
               now(), now())`,
            {
              replacements: {
                id: annotationId,
                projectId: scope.projectId,
                seriesId: scope.seriesId,
                imageId: body.patientImageId,
                owner,
                sha: image.fileSha256,
                kind: rep.kind,
                representation: JSON.stringify(rep),
                fingerprint: body.imageFingerprint,
                calibrationBasis,
              },
              transaction,
            }
          );
        } catch (error) {
          // The id was taken concurrently in another Series: never say so.
          if (error instanceof UniqueConstraintError) throw notFound();
          throw error;
        }
        await appendLedger(
          transaction,
          { id: annotationId, ownerId: owner, projectId: scope.projectId, seriesId: scope.seriesId },
          { mutationId, action: 'created', revisionBefore: 0, revisionAfter: 1, resultDeleted: false, hash, status: 201 }
        );
        return applied(transaction, annotationId, 201, 'created');
      }

      if (row.revision !== expectedRevision)
        throw new AnnotationError(409, 'REVISION_CONFLICT', view(row));
      if (
        !row.deleted &&
        canonicalJson(row.representation) === canonicalJson(rep) &&
        row.imageFingerprint === body.imageFingerprint &&
        row.calibrationBasis === calibrationBasis
      ) {
        await appendLedger(transaction, row, {
          mutationId, action: 'unchanged', revisionBefore: row.revision,
          revisionAfter: row.revision, resultDeleted: false, hash, status: 200,
        });
        return applied(transaction, annotationId, 200, 'unchanged');
      }
      const action = row.deleted ? 'restored' : 'updated';
      await sequelize.query(
        `UPDATE project_image_annotations
         SET revision = revision + 1, deleted = false, "deletedAt" = NULL,
             representation = CAST(:representation AS jsonb),
             "imageFingerprint" = :fingerprint, "calibrationBasis" = :calibrationBasis,
             "updatedAt" = now()
         WHERE id = :id AND "ownerId" = :owner AND revision = :expected`,
        {
          replacements: {
            id: annotationId,
            owner,
            expected: expectedRevision,
            representation: JSON.stringify(rep),
            fingerprint: body.imageFingerprint,
            calibrationBasis,
          },
          transaction,
        }
      );
      await appendLedger(transaction, row, {
        mutationId, action, revisionBefore: row.revision,
        revisionAfter: row.revision + 1, resultDeleted: false, hash, status: 200,
      });
      return applied(transaction, annotationId, 200, action);
    });
  } catch (error) {
    if (error instanceof UniqueConstraintError) throw notFound();
    return reconcileRefusal(error, scope, annotationId, mutationId, owner, hash);
  }
};

/** Tombstone one own annotation (never a hard delete). No image version is needed. */
export const deleteAnnotation = async (
  ctx: Ctx,
  scope: ProjectWriteContext,
  annotationId: string,
  mutationId: string,
  expectedRevision: number
): Promise<AnnotationWriteResult> => {
  const owner = requireProjectClinicalReviewer(ctx).id;
  const hash = requestHash({ op: 'delete', expectedRevision });
  const early = await replayBeforeMutation(scope, annotationId, mutationId, owner, hash);
  if (early) return early;
  try {
    return await withProjectMutation(ctx, scope, async (transaction, reviewer) => {
      if (reviewer.id !== owner) throw notFound();
      const replay = await findReplay(transaction, annotationId, mutationId, owner, scope, hash);
      if (replay) return replay;
      const row = await readRow(annotationId, transaction, true);
      if (!row || !isOwn(row, owner, scope)) throw notFound();
      if (row.revision !== expectedRevision)
        throw new AnnotationError(409, 'REVISION_CONFLICT', view(row));
      if (row.deleted) {
        await appendLedger(transaction, row, {
          mutationId, action: 'unchanged', revisionBefore: row.revision,
          revisionAfter: row.revision, resultDeleted: true, hash, status: 200,
        });
        return applied(transaction, annotationId, 200, 'unchanged');
      }
      await sequelize.query(
        `UPDATE project_image_annotations
         SET revision = revision + 1, deleted = true, "deletedAt" = now(), "updatedAt" = now()
         WHERE id = :id AND "ownerId" = :owner AND revision = :expected`,
        { replacements: { id: annotationId, owner, expected: expectedRevision }, transaction }
      );
      await appendLedger(transaction, row, {
        mutationId, action: 'deleted', revisionBefore: row.revision,
        revisionAfter: row.revision + 1, resultDeleted: true, hash, status: 200,
      });
      return applied(transaction, annotationId, 200, 'deleted');
    });
  } catch (error) {
    return reconcileRefusal(error, scope, annotationId, mutationId, owner, hash);
  }
};
