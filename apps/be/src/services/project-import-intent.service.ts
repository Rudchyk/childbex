import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import {
  ProjectImport,
  ProjectImportSeries,
  type ProjectImportAttributes,
  type ProjectImportCreationAttributes,
  type ProjectImportState,
} from '../db/models/ProjectImport.model';
import { sequelize } from '../db/sequelize';

export type ImportIntentInput = ProjectImportCreationAttributes;
export interface ImportIntentScanCursor {
  uploadId: string;
  /** PostgreSQL text preserves microseconds for stable keyset pagination. */
  createdAt: string;
}
export interface ImportIntentStore {
  create(input: ImportIntentInput, transaction: Transaction): Promise<void>;
  get(uploadId: string): Promise<ProjectImportAttributes | null>;
  close(uploadId: string, state: 'CANCELLED' | 'EXPIRED'): Promise<boolean>;
  listOpenBefore(
    cutoff: Date,
    after: ImportIntentScanCursor | undefined,
    limit: number
  ): Promise<ImportIntentScanCursor[]>;
}

const plain = (row: ProjectImport) =>
  row.get({ plain: true }) as ProjectImportAttributes;

export const listOpenProjectImportsBefore = (
  db: Sequelize,
  cutoff: Date,
  after: ImportIntentScanCursor | undefined,
  limit: number
) => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid project import scan limit');
  return db.query<ImportIntentScanCursor>(
    `SELECT "uploadId", "createdAt"::text AS "createdAt" FROM project_imports
     WHERE state IN ('PENDING', 'HASH_BOUND') AND "createdAt" <= $1
       AND ($2::timestamptz IS NULL OR
            ("createdAt", "uploadId") > ($2::timestamptz, $3::uuid))
     ORDER BY "createdAt", "uploadId" LIMIT $4`,
    {
      bind: [cutoff, after?.createdAt ?? null, after?.uploadId ?? null, limit],
      type: QueryTypes.SELECT,
    }
  );
};

export const closeProjectImportIntent = (
  db: Sequelize,
  uploadId: string,
  state: 'CANCELLED' | 'EXPIRED'
) =>
  db.transaction(async (transaction) => {
    const [row] = await db.query<{ state: ProjectImportState }>(
      `SELECT state FROM project_imports WHERE "uploadId" = $1 FOR UPDATE`,
      { bind: [uploadId], type: QueryTypes.SELECT, transaction }
    );
    if (!row) return false;
    if (row.state === state) return true;
    if (['COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(row.state))
      return false;
    await db.query(
      `UPDATE project_imports SET state = $2 WHERE "uploadId" = $1`,
      { bind: [uploadId, state], transaction }
    );
    return true;
  });

export const projectImportIntentStore: ImportIntentStore = {
  async create(input, transaction) {
    await ProjectImport.create(input, { transaction });
  },
  async get(uploadId) {
    const row = await ProjectImport.findByPk(uploadId);
    return row ? plain(row) : null;
  },
  async listOpenBefore(cutoff, after, limit) {
    return listOpenProjectImportsBefore(sequelize, cutoff, after, limit);
  },
  async close(uploadId, state) {
    return closeProjectImportIntent(sequelize, uploadId, state);
  },
};

/** Internal only: hash the trusted assembled file. No client hash endpoint. */
export const bindVerifiedArchive = async (
  uploadId: string,
  assembledPath: string
) => {
  const info = await stat(assembledPath);
  if (!info.isFile()) throw new Error('Assembled archive is not a file');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(assembledPath)) hash.update(chunk);
  const digest = hash.digest('hex');
  return sequelize.transaction(async (transaction) => {
    const row = await ProjectImport.findByPk(uploadId, {
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!row || Number(row.declaredSize) !== info.size)
      throw new Error('Project import archive size mismatch');
    if (row.state === 'HASH_BOUND' && row.archiveSha256 === digest)
      return digest;
    if (row.state !== 'PENDING')
      throw new Error('Project import cannot bind archive hash');
    await row.update(
      { state: 'HASH_BOUND', archiveSha256: digest, hashBoundAt: new Date() },
      { transaction }
    );
    return digest;
  });
};

/** Permanent validation failure only. Retryable errors leave HASH_BOUND intact. */
export const rejectVerifiedArchive = (uploadId: string) =>
  sequelize.transaction(async (transaction) => {
    const row = await ProjectImport.findByPk(uploadId, {
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!row || row.state !== 'HASH_BOUND')
      throw new Error('Only a verified project import can be rejected');
    await row.update({ state: 'REJECTED' }, { transaction });
  });

export type CommittedImportSeries =
  | { seriesId: string; disposition: 'CREATED'; provenance: 'initial' }
  | {
      seriesId: string;
      disposition: 'REUSED_MEMBERSHIP_ADDED';
      provenance: 'archive_add';
    }
  | {
      seriesId: string;
      disposition: 'REUSED_ALREADY_MEMBER';
      provenance: null;
    };

export const validImportSeriesReceipt = (
  series: unknown
): series is CommittedImportSeries[] => {
  if (!Array.isArray(series) || series.length === 0) return false;
  const ids = new Set<string>();
  for (const item of series) {
    if (!item || typeof item !== 'object') return false;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.seriesId !== 'string' ||
      !entry.seriesId ||
      ids.has(entry.seriesId)
    )
      return false;
    ids.add(entry.seriesId);
    if (
      !(
        (entry.disposition === 'CREATED' && entry.provenance === 'initial') ||
        (entry.disposition === 'REUSED_MEMBERSHIP_ADDED' &&
          entry.provenance === 'archive_add') ||
        (entry.disposition === 'REUSED_ALREADY_MEMBER' &&
          entry.provenance === null)
      )
    )
      return false;
  }
  return true;
};

/** Must be called inside the future hierarchy/membership transaction.
 * DB triggers recheck Series membership, patient ownership and receipt count. */
export const commitImportReceipt = async (
  input: {
    uploadId: string;
    archiveSha256: string;
    archiveStorageKey: string;
    importedImages: number;
    alreadyImported: number;
    brokenImages: number;
    skippedFiles: number;
    series: CommittedImportSeries[];
  },
  transaction: Transaction
) => {
  const row = await ProjectImport.findByPk(input.uploadId, {
    lock: transaction.LOCK.UPDATE,
    transaction,
  });
  if (
    !row ||
    row.state !== 'HASH_BOUND' ||
    row.archiveSha256 !== input.archiveSha256
  )
    throw new Error('Project import binding or state mismatch');
  if (!validImportSeriesReceipt(input.series))
    throw new Error('Invalid project import Series receipt');
  await ProjectImportSeries.bulkCreate(
    input.series.map((entry) => ({ ...entry, uploadId: input.uploadId })),
    { transaction }
  );
  await row.update(
    {
      state: 'COMMITTED',
      receiptImportedImages: input.importedImages,
      receiptReusedImages: input.alreadyImported,
      receiptSeriesCount: input.series.length,
      receiptBrokenImages: input.brokenImages,
      receiptSkippedFiles: input.skippedFiles,
      archiveStorageKey: input.archiveStorageKey,
      committedAt: new Date(),
    },
    { transaction }
  );
};
