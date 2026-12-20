import { randomBytes } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { ArchiveExtension } from '@libs/constants';
import {
  ProjectUploadTargetSchema,
  UploadSessionStatus,
  Value,
  type ProjectUploadTarget,
  type UploadSessionResult,
} from '@libs/schemas';

/** Persisted state of an upload session. The storage namespace is authoritative. */
interface SessionRecordBase {
  uploadId: string;
  patientId: string;
  /** Keycloak subject of the user who created the session. */
  ownerSub: string;
  /** Allowlisted archive extension; the client file name is never stored. */
  extension: ArchiveExtension;
  /** Opaque client-provided identifier for finding the session again. */
  clientFingerprint?: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
  status: UploadSessionStatus;
  /** Stored chunks: index -> hex SHA-256. */
  chunks: Record<string, string>;
  /** SHA-256 of the assembled archive. */
  sha256?: string;
  retryable: boolean;
  error?: { code: string; message: string };
  result?: UploadSessionResult;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

/** v1 is legacy-only. v2 is a private, immutable project upload intent.
 * NEW reserves patientId but does not create a Patient until final import. */
export interface ProjectSessionIntent {
  projectId: string;
  target: ProjectUploadTarget;
  ownerName: string;
}

export type SessionRecord = SessionRecordBase &
  (
    | { version: 1; projectIntent?: never }
    | { version: 2; projectIntent: ProjectSessionIntent }
    | { version: 3; projectIntent: ProjectSessionIntent }
  );

const UUID_RX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isValidUploadId = (value: string) =>
  typeof value === 'string' && UUID_RX.test(value);

export const validProjectIntent = (intent: ProjectSessionIntent) =>
  !!intent &&
  isValidUploadId(intent.projectId) &&
  typeof intent.ownerName === 'string' &&
  !!intent.ownerName.trim() &&
  Value.Check(ProjectUploadTargetSchema, intent.target) &&
  (intent.target.kind === 'EXISTING' || !!intent.target.name.trim());

/** File system layout of the session store. */
export class SessionPaths {
  constructor(
    readonly rootDir: string,
    readonly kind: 'legacy' | 'project' | 'project-v3' = 'legacy'
  ) {}

  /** Throws for anything that is not a UUID, before it is used in a path. */
  dir(uploadId: string) {
    if (!isValidUploadId(uploadId)) throw new Error('Invalid upload id');
    return path.join(
      this.rootDir,
      ...(this.kind === 'project' ? ['project-v2'] : []),
      ...(this.kind === 'project-v3' ? ['project-v3'] : []),
      uploadId.toLowerCase()
    );
  }
  record(uploadId: string) {
    return path.join(this.dir(uploadId), 'session.json');
  }
  chunksDir(uploadId: string) {
    return path.join(this.dir(uploadId), 'chunks');
  }
  chunk(uploadId: string, index: number) {
    return path.join(
      this.chunksDir(uploadId),
      `${String(index).padStart(6, '0')}.chunk`
    );
  }
  incoming(uploadId: string, index: number) {
    return path.join(
      this.chunksDir(uploadId),
      `.incoming-${index}-${randomBytes(6).toString('hex')}`
    );
  }
  assembled(uploadId: string) {
    return path.join(this.dir(uploadId), 'assembled.bin');
  }
  assembling(uploadId: string) {
    return path.join(this.dir(uploadId), 'assembled.tmp');
  }
  lock(uploadId: string) {
    return path.join(this.dir(uploadId), 'assemble.lock');
  }
}

export const readRecord = async (
  paths: SessionPaths,
  uploadId: string
): Promise<SessionRecord | null> => {
  try {
    const record = JSON.parse(
      await readFile(paths.record(uploadId), 'utf8')
    ) as SessionRecord;
    if (
      !record ||
      typeof record.ownerSub !== 'string' ||
      !record.ownerSub ||
      !isValidUploadId(record.patientId) ||
      !Number.isSafeInteger(record.fileSize) ||
      record.fileSize <= 0 ||
      !Number.isSafeInteger(record.chunkSize) ||
      record.chunkSize <= 0 ||
      !Number.isSafeInteger(record.totalChunks) ||
      record.totalChunks !== Math.ceil(record.fileSize / record.chunkSize) ||
      !Object.values(UploadSessionStatus).includes(record.status) ||
      !record.chunks ||
      typeof record.chunks !== 'object' ||
      Array.isArray(record.chunks) ||
      !Number.isFinite(Date.parse(record.expiresAt))
    )
      return null;
    if (record.uploadId !== uploadId.toLowerCase()) return null;
    if (paths.kind === 'legacy' && record.version === 1) {
      // A malformed scoped record must never be interpreted as legacy.
      return record.projectIntent === undefined ? record : null;
    }
    if (
      !(
        (paths.kind === 'project' && record.version === 2) ||
        (paths.kind === 'project-v3' && record.version === 3)
      )
    )
      return null;
    const intent = record.projectIntent;
    if (
      !validProjectIntent(intent) ||
      !isValidUploadId(record.patientId) ||
      typeof record.ownerSub !== 'string' ||
      !record.ownerSub ||
      (intent.target.kind === 'EXISTING' &&
        intent.target.patientId !== record.patientId)
    )
      return null;
    return record;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      error instanceof SyntaxError ||
      error instanceof TypeError ||
      code === 'ENOENT' ||
      code === 'ENOTDIR'
    )
      return null;
    throw error;
  }
};

/** Atomic write: temp file + rename, so readers never see a partial record. */
export const writeRecord = async (
  paths: SessionPaths,
  record: SessionRecord
) => {
  if (
    (paths.kind === 'legacy' && record.version !== 1) ||
    (paths.kind === 'project' && record.version !== 2) ||
    (paths.kind === 'project-v3' && record.version !== 3)
  ) {
    throw new Error('Session storage namespace mismatch');
  }
  const target = paths.record(record.uploadId);
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(record, null, 2), { mode: 0o600 });
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

export const removeSessionDir = (paths: SessionPaths, uploadId: string) =>
  rm(paths.dir(uploadId), {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });

/** Cross-request lock based on atomic directory creation. */
export const tryAcquireLock = async (paths: SessionPaths, uploadId: string) => {
  try {
    await mkdir(paths.lock(uploadId));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
};

export const releaseLock = (paths: SessionPaths, uploadId: string) =>
  rmdir(paths.lock(uploadId)).catch(() => undefined);

/** Serialises async critical sections per key (single backend instance). */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(fn);
    this.tails.set(key, current);
    try {
      return await current;
    } finally {
      if (this.tails.get(key) === current) this.tails.delete(key);
    }
  }
}
