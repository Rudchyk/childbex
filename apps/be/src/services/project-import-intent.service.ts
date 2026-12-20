import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import {
  ProjectImport,
  type ProjectImportAttributes,
  type ProjectImportCreationAttributes,
  type ProjectImportState,
} from '../db/models/ProjectImport.model';
import { sequelize } from '../db/sequelize';

export type ImportIntentInput = ProjectImportCreationAttributes;
export interface ImportIntentScanCursor {
  uploadId: string;
  /** Canonical UTC text preserves PostgreSQL microseconds across time zones. */
  expiresAt: string;
  storageId: string;
}
export interface ImportIntentStore {
  create(input: ImportIntentInput, transaction: Transaction): Promise<void>;
  get(uploadId: string): Promise<ProjectImportAttributes | null>;
  close(uploadId: string, state: 'CANCELLED' | 'EXPIRED'): Promise<boolean>;
  expireIfDue(uploadId: string, now: Date): Promise<boolean>;
  renew(uploadId: string, now: Date, expiresAt: Date): Promise<boolean>;
  storageIds(): Promise<string[]>;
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
  limit: number,
  transaction?: Transaction
) => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Invalid project import scan limit');
  const condition = after
    ? `AND ("expiresAt", "uploadId") > ($2::timestamptz, $3::uuid)`
    : '';
  const bind = after
    ? [cutoff, after.expiresAt, after.uploadId, limit]
    : [cutoff, limit];
  return db.query<ImportIntentScanCursor>(
    `SELECT "uploadId", "storageId",
       to_char(project_imports."expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt"
     FROM project_imports
     WHERE state IN ('PENDING', 'HASH_BOUND') AND project_imports."expiresAt" <= $1
       ${condition}
     ORDER BY project_imports."expiresAt", project_imports."uploadId" LIMIT $${
       after ? 4 : 2
     }`,
    {
      bind,
      type: QueryTypes.SELECT,
      transaction,
    }
  );
};

export const expireProjectImportIfDue = (
  db: Sequelize,
  uploadId: string,
  now: Date
) =>
  db.transaction(async (transaction) => {
    const [row] = await db.query<{
      state: ProjectImportState;
      due: boolean;
    }>(
      `SELECT state, "expiresAt" <= $2::timestamptz AS due
       FROM project_imports WHERE "uploadId" = $1 FOR UPDATE`,
      { bind: [uploadId, now], type: QueryTypes.SELECT, transaction }
    );
    if (!row) return false;
    if (['COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(row.state))
      return true;
    if (!row.due) return false;
    await db.query(
      `UPDATE project_imports SET state = 'EXPIRED' WHERE "uploadId" = $1`,
      { bind: [uploadId], transaction }
    );
    return true;
  });

export const renewProjectImport = (
  db: Sequelize,
  uploadId: string,
  now: Date,
  expiresAt: Date
) =>
  db.transaction(async (transaction) => {
    const [row] = await db.query<{
      state: ProjectImportState;
      expired: boolean;
      backward: boolean;
    }>(
      `SELECT state, "expiresAt" <= $2::timestamptz AS expired,
         "expiresAt" > $3::timestamptz AS backward
       FROM project_imports WHERE "uploadId" = $1 FOR UPDATE`,
      { bind: [uploadId, now, expiresAt], type: QueryTypes.SELECT, transaction }
    );
    if (
      !row ||
      !['PENDING', 'HASH_BOUND'].includes(row.state) ||
      row.expired ||
      row.backward
    )
      return false;
    await db.query(
      `UPDATE project_imports SET "expiresAt" = $2 WHERE "uploadId" = $1`,
      { bind: [uploadId, expiresAt], transaction }
    );
    return true;
  });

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
  async storageIds() {
    const rows = await sequelize.query<{ storageId: string }>(
      `SELECT DISTINCT "storageId" FROM project_imports LIMIT 2`,
      { type: QueryTypes.SELECT }
    );
    return rows.map((row) => row.storageId);
  },
  async renew(uploadId, now, expiresAt) {
    return renewProjectImport(sequelize, uploadId, now, expiresAt);
  },
  async expireIfDue(uploadId, now) {
    return expireProjectImportIfDue(sequelize, uploadId, now);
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
  transaction: Transaction,
  db: Sequelize = sequelize,
  schema = 'public'
) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema))
    throw new Error('Invalid project import schema');
  const schemaName = db.getQueryInterface().quoteIdentifier(schema);
  const intentsTable = `${schemaName}.project_imports`;
  const receiptsTable = `${schemaName}.project_import_series`;
  if (!validImportSeriesReceipt(input.series))
    throw new Error('Invalid project import Series receipt');
  const [row] = await db.query<{
    state: ProjectImportState;
    archiveSha256: string | null;
  }>(
    `SELECT state, "archiveSha256" FROM ${intentsTable}
     WHERE "uploadId" = $1 FOR UPDATE`,
    { bind: [input.uploadId], type: QueryTypes.SELECT, transaction }
  );
  if (
    !row ||
    row.state !== 'HASH_BOUND' ||
    row.archiveSha256 !== input.archiveSha256
  )
    throw new Error('Project import binding or state mismatch');
  for (const entry of input.series) {
    await db.query(
      `INSERT INTO ${receiptsTable}
       ("uploadId", "seriesId", disposition, provenance)
       VALUES ($1, $2, $3, $4)`,
      {
        bind: [
          input.uploadId,
          entry.seriesId,
          entry.disposition,
          entry.provenance,
        ],
        transaction,
      }
    );
  }
  await db.query(
    `UPDATE ${intentsTable} SET state = 'COMMITTED',
      "receiptImportedImages" = $2, "receiptReusedImages" = $3,
      "receiptSeriesCount" = $4, "receiptBrokenImages" = $5,
      "receiptSkippedFiles" = $6, "archiveStorageKey" = $7,
      "committedAt" = now() WHERE "uploadId" = $1`,
    {
      bind: [
        input.uploadId,
        input.importedImages,
        input.alreadyImported,
        input.series.length,
        input.brokenImages,
        input.skippedFiles,
        input.archiveStorageKey,
      ],
      transaction,
    }
  );
};
