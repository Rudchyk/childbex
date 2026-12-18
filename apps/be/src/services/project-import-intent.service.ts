import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Transaction } from 'sequelize';
import {
  ProjectImport,
  ProjectImportSeries,
  type ProjectImportAttributes,
  type ProjectImportCreationAttributes,
  type ProjectImportDisposition,
} from '../db/models/ProjectImport.model';
import { sequelize } from '../db/sequelize';

export type ImportIntentInput = ProjectImportCreationAttributes;
export interface ImportIntentStore {
  create(input: ImportIntentInput, transaction: Transaction): Promise<void>;
  get(uploadId: string): Promise<ProjectImportAttributes | null>;
  close(uploadId: string, state: 'CANCELLED' | 'EXPIRED'): Promise<boolean>;
}

const plain = (row: ProjectImport) =>
  row.get({ plain: true }) as ProjectImportAttributes;

export const projectImportIntentStore: ImportIntentStore = {
  async create(input, transaction) {
    await ProjectImport.create(input, { transaction });
  },
  async get(uploadId) {
    const row = await ProjectImport.findByPk(uploadId);
    return row ? plain(row) : null;
  },
  async close(uploadId, state) {
    return sequelize.transaction(async (transaction) => {
      const row = await ProjectImport.findByPk(uploadId, {
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      if (!row) return false;
      if (row.state === state) return true;
      if (
        row.state === 'COMMITTED' ||
        row.state === 'CANCELLED' ||
        row.state === 'EXPIRED' ||
        row.state === 'REJECTED'
      )
        return false;
      await row.update({ state }, { transaction });
      return true;
    });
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

export interface CommittedImportSeries {
  seriesId: string;
  disposition: ProjectImportDisposition;
  provenance: 'initial' | 'archive_add' | null;
}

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
  if (
    !input.series.length ||
    new Set(input.series.map((entry) => entry.seriesId)).size !==
      input.series.length
  )
    throw new Error('Invalid project import Series receipt');
  await ProjectImportSeries.bulkCreate(
    input.series.map((entry) => ({
      uploadId: input.uploadId,
      seriesId: entry.seriesId,
      disposition: entry.disposition,
      provenance: entry.provenance,
    })),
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
