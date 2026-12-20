import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import path from 'node:path';
import type { ArchiveExtension } from '@libs/constants';
import type { Transaction } from 'sequelize';
import {
  UploadSessionStatus,
  type UploadSession,
  type UploadSessionResult,
  type ProjectUploadSession,
} from '@libs/schemas';
import { logger } from '../logger.service';
import { withPhase } from '../diagnostics/event-loop.diagnostics';
import { ArchiveError, isArchiveError } from '../archive/archive.errors';
import { requireAllowedExtension } from '../archive/archive.detect';
import type { UploadSessionConfig } from './upload-session.config';
import { UploadSessionError, sessionNotFound } from './upload-session.errors';
import { assertPrivateUploadStorage } from './upload-storage-boundary';
import { checkProjectUploadStorage } from './upload-storage-identity';
import type {
  ImportIntentScanCursor,
  ImportIntentStore,
} from '../project-import-intent.service';
import {
  KeyedMutex,
  SessionPaths,
  isValidUploadId,
  readRecord,
  releaseLock,
  removeSessionDir,
  tryAcquireLock,
  writeRecord,
  validProjectIntent,
  type SessionRecord,
  type ProjectSessionIntent,
} from './upload-session.store';

export interface ImportArchiveRequest {
  uploadId: string;
  patientId: string;
  archivePath: string;
  extension: ArchiveExtension;
  size: number;
  sha256: string;
}

export interface UploadSessionDeps {
  /** Runs the existing archive validation/extraction/DICOM ingestion. */
  importArchive(request: ImportArchiveRequest): Promise<UploadSessionResult>;
  patientExists(patientId: string): Promise<boolean>;
  /** Required for project v3; deliberately absent from legacy-only tests. */
  importIntents?: ImportIntentStore;
  /** Publicly served directories; the session store must not be inside them. */
  publicRoots?: string[];
  now?: () => number;
  /** Filesystem fault injection for reconciliation tests. */
  lstatProjectEntry?: (entry: string) => Promise<Stats>;
  readSessionRecord?: typeof readRecord;
  /** Storage health fault injection; production uses the real write/read probe. */
  storageHealthProbe?: (directory: string) => Promise<void>;
}

interface ScannedSessionEntry {
  paths: SessionPaths;
  uploadId: string;
  directory: boolean;
  record: SessionRecord | null;
}

type CleanupWarning = (
  uploadId: string,
  message: string,
  code?: string
) => void;

const entryErrorCode = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code;

/** The storage check distinguishes a local bad entry from a failed root. */
const isLocalEntryError = (error: unknown) =>
  [
    'EACCES',
    'EPERM',
    'EIO',
    'EBUSY',
    'EISDIR',
    'ENOTDIR',
    'ELOOP',
    'UNKNOWN',
  ].includes(entryErrorCode(error) ?? '');

export interface PutChunkInput {
  uploadId: string;
  ownerSub: string;
  /** Missing means legacy-only, not any project. */
  projectId?: string;
  index: string;
  chunkCount: string | null;
  sha256: string | null;
  contentLength: string | null;
  body: AsyncIterable<Uint8Array> | null;
  /** Runs only after the HTTP body has been received and verified. */
  commitGuard?: <T>(commit: () => Promise<T>) => Promise<T>;
}

const { UPLOADING, ASSEMBLING, PROCESSING, COMPLETED, FAILED } =
  UploadSessionStatus;

const SHA256_RX = /^[0-9a-f]{64}$/i;
const CLIENT_FINGERPRINT_RX = /^[A-Za-z0-9_-]{16,128}$/;
const INDEX_RX = /^(0|[1-9][0-9]*)$/;
const CREATE_LOCK = '__create__';

const invalidChunk = (message: string) =>
  new UploadSessionError('INVALID_CHUNK', message);

/** A processing failure that retrying cannot fix. */
class PermanentUploadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/**
 * Archive validation errors are permanent (the same bytes fail again);
 * server-side extraction failures (disk full, permissions) are retryable.
 */
const toPermanentError = (error: unknown) => {
  if (error instanceof PermanentUploadError) return error;
  if (isArchiveError(error) && error.code !== 'EXTRACTION_FAILED') {
    return new PermanentUploadError(error.code, error.message);
  }
  return null;
};

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false
  );

/** Maps "disk full" to a client-facing error; rethrows everything else. */
const rethrowStorageError = (error: unknown): never => {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
    throw new UploadSessionError(
      'INSUFFICIENT_STORAGE',
      'The server is out of storage for uploads. Please try again later.'
    );
  }
  throw error;
};

/**
 * Chunked, resumable archive uploads. Session state lives on the file system
 * (single backend instance); in-process locks serialise state changes.
 * After all chunks are assembled, the archive is handed to the existing
 * ingestion pipeline (`deps.importArchive`), which performs all archive
 * validation and extraction security checks.
 */
export class UploadSessionService {
  private readonly paths: SessionPaths;
  private readonly projectPaths: SessionPaths;
  private readonly projectV3Paths: SessionPaths;
  private readonly mutex = new KeyedMutex();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly pendingCreates = new Map<string, 'inflight' | 'uncertain'>();
  private orphanScanCursor?: ImportIntentScanCursor;
  private storageId?: string;
  private readonly chunkWrites = new Map<string, number>();
  private readonly incomingFiles = new Set<string>();
  private cleanupTimer?: NodeJS.Timeout;

  constructor(
    private readonly config: UploadSessionConfig,
    private readonly deps: UploadSessionDeps
  ) {
    this.paths = new SessionPaths(config.rootDir);
    this.projectPaths = new SessionPaths(config.rootDir, 'project');
    this.projectV3Paths = new SessionPaths(config.rootDir, 'project-v3');
  }

  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  get storageRoot() {
    return this.config.rootDir;
  }

  /** Prepares the store and recovers sessions interrupted by a restart. */
  async init(additionalPublicRoots: string[] = []) {
    const root = this.config.rootDir;
    const publicRoots = [
      ...(this.deps.publicRoots ?? []),
      ...additionalPublicRoots,
    ];
    await assertPrivateUploadStorage(root, publicRoots);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await assertPrivateUploadStorage(root, publicRoots);
    if (this.deps.importIntents) {
      this.storageId = await checkProjectUploadStorage(
        root,
        await this.intentStore().storageIds(),
        true,
        true,
        this.deps.storageHealthProbe
      );
    }
    await this.cleanup();
  }

  startCleanupTimer() {
    this.stopCleanupTimer();
    this.cleanupTimer = setInterval(() => {
      this.cleanup().catch((error) =>
        logger.error(
          {
            code: entryErrorCode(error),
            name: error instanceof Error ? error.name : 'UnknownError',
          },
          'upload session cleanup failed'
        )
      );
    }, this.config.cleanupIntervalMs);
    this.cleanupTimer.unref();
  }

  stopCleanupTimer() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
  }

  /** Resolves when all background assembly/import jobs have finished. */
  async whenIdle() {
    while (this.jobs.size) {
      await Promise.allSettled([...this.jobs.values()]);
    }
  }

  // ------------------------------------------------------------- views ---

  private expectedChunkSize(record: SessionRecord, index: number) {
    return index < record.totalChunks - 1
      ? record.chunkSize
      : record.fileSize - record.chunkSize * (record.totalChunks - 1);
  }

  private toView(record: SessionRecord): UploadSession | ProjectUploadSession {
    const received = Object.keys(record.chunks)
      .map(Number)
      .sort((a, b) => a - b);
    const receivedSet = new Set(received);
    const missing: number[] = [];
    for (let i = 0; i < record.totalChunks; i++) {
      if (!receivedSet.has(i)) missing.push(i);
    }
    return {
      uploadId: record.uploadId,
      patientId: record.patientId,
      ...(record.version !== 1
        ? {
            projectId: record.projectIntent.projectId,
            targetKind: record.projectIntent.target.kind,
          }
        : {}),
      status: record.status,
      fileSize: record.fileSize,
      extension: record.extension,
      ...(record.clientFingerprint
        ? { clientFingerprint: record.clientFingerprint }
        : {}),
      chunkSize: record.chunkSize,
      totalChunks: record.totalChunks,
      receivedChunks: received,
      missingChunks: missing,
      expiresAt: record.expiresAt,
      retryable: record.retryable,
      ...(record.error ? { error: record.error } : {}),
      ...(record.result ? { result: record.result } : {}),
    };
  }

  private touch(record: SessionRecord, ttlMs = this.config.sessionTtlMs) {
    const now = this.now();
    record.updatedAt = new Date(now).toISOString();
    record.expiresAt = new Date(now + ttlMs).toISOString();
  }

  private isExpired(record: SessionRecord) {
    return (
      record.status !== ASSEMBLING &&
      record.status !== PROCESSING &&
      this.now() > Date.parse(record.expiresAt)
    );
  }

  /** Loads a session of the given owner; anything else is "not found". */
  private async loadOwned(
    uploadId: string,
    ownerSub: string,
    projectId?: string
  ) {
    if (!isValidUploadId(uploadId)) throw sessionNotFound();
    const read = async (paths: SessionPaths) => {
      try {
        return await (this.deps.readSessionRecord ?? readRecord)(
          paths,
          uploadId
        );
      } catch (error) {
        if (entryErrorCode(error) === 'EISDIR') return null;
        throw error;
      }
    };
    const record =
      projectId === undefined
        ? await read(this.paths)
        : (await read(this.projectV3Paths)) ?? (await read(this.projectPaths));
    if (
      !record ||
      record.ownerSub !== ownerSub ||
      !this.inScope(record, projectId) ||
      (record.version !== 3 && this.isExpired(record))
    ) {
      throw sessionNotFound();
    }
    if (record.version === 3) await this.assertImportBinding(record);
    return record;
  }

  private intentStore() {
    if (!this.deps.importIntents)
      throw new Error('Project import intent store is unavailable');
    return this.deps.importIntents;
  }

  private async verifyProjectStorage(probe = false) {
    if (!this.storageId)
      throw new Error('Project upload storage has not been initialized');
    await checkProjectUploadStorage(
      this.config.rootDir,
      [this.storageId],
      false,
      probe,
      this.deps.storageHealthProbe
    );
    return this.storageId;
  }

  private async assertImportBinding(
    record: SessionRecord,
    allowExpired = false
  ) {
    if (record.version !== 3) return;
    await this.verifyProjectStorage();
    const binding = await this.intentStore().get(record.uploadId);
    const target = record.projectIntent.target;
    if (
      !binding ||
      binding.sessionVersion !== 3 ||
      binding.storageId !== this.storageId ||
      binding.projectId !== record.projectIntent.projectId ||
      binding.actorId !== record.ownerSub ||
      binding.actorName !== record.projectIntent.ownerName ||
      binding.targetKind !== target.kind ||
      binding.patientId !== record.patientId ||
      Number(binding.declaredSize) !== record.fileSize ||
      binding.archiveExtension !== record.extension ||
      (target.kind === 'EXISTING' && target.patientId !== binding.patientId) ||
      (target.kind === 'NEW' &&
        binding.state !== 'COMMITTED' &&
        (binding.newPatientName !== target.name ||
          binding.newPatientSlug !== (target.slug ?? null) ||
          binding.newPatientNotes !== (target.notes ?? null))) ||
      ['CANCELLED', 'EXPIRED', 'REJECTED'].includes(binding.state) ||
      (binding.archiveSha256 !== null &&
        record.sha256 !== undefined &&
        binding.archiveSha256 !== record.sha256)
    ) {
      throw sessionNotFound();
    }
    if (binding.state !== 'COMMITTED') {
      if (!allowExpired && this.now() >= binding.expiresAt.getTime())
        throw sessionNotFound();
      record.expiresAt = binding.expiresAt.toISOString();
    }
    return binding;
  }

  private pathsFor(projectId?: string, version?: 1 | 2 | 3) {
    if (projectId === undefined) return this.paths;
    return version === 3 ? this.projectV3Paths : this.projectPaths;
  }

  private inScope(record: SessionRecord, projectId?: string) {
    return projectId === undefined
      ? record.version === 1
      : (record.version === 2 || record.version === 3) &&
          record.projectIntent.projectId === projectId;
  }

  private patientExists(record: SessionRecord) {
    // A new patient's UUID is reserved, not inserted. Do not delete its
    // session on restart/cleanup just because the Patient does not exist yet.
    return record.version !== 1 && record.projectIntent.target.kind === 'NEW'
      ? Promise.resolve(true)
      : this.deps.patientExists(record.patientId);
  }

  private async scanSessionEntries(): Promise<ScannedSessionEntry[]> {
    const entries: ScannedSessionEntry[] = [];
    for (const paths of [this.paths, this.projectPaths, this.projectV3Paths]) {
      const root =
        paths.kind === 'project'
          ? path.join(paths.rootDir, 'project-v2')
          : paths.kind === 'project-v3'
          ? path.join(paths.rootDir, 'project-v3')
          : paths.rootDir;
      let names: string[];
      try {
        names = await readdir(root);
      } catch (error) {
        if (paths.kind === 'project' && entryErrorCode(error) === 'ENOENT')
          continue;
        throw error;
      }
      for (const uploadId of names.filter(isValidUploadId)) {
        let directory = true;
        let record: SessionRecord | null = null;
        try {
          const info = await lstat(paths.dir(uploadId));
          directory = info.isDirectory() && !info.isSymbolicLink();
          if (directory)
            record = await (this.deps.readSessionRecord ?? readRecord)(
              paths,
              uploadId
            );
        } catch (error) {
          if (entryErrorCode(error) === 'ENOENT') continue;
          if (!isLocalEntryError(error)) throw error;
          if (this.deps.importIntents) await this.verifyProjectStorage(true);
          record = null;
        }
        entries.push({ paths, uploadId, directory, record });
      }
    }
    return entries;
  }

  private async listRecords(): Promise<SessionRecord[]> {
    const records = (await this.scanSessionEntries())
      .map((entry) => entry.record)
      .filter((record): record is SessionRecord => !!record);
    const valid = await Promise.all(
      records.map(async (record) => {
        if (record.version !== 3) return true;
        try {
          const binding = await this.assertImportBinding(record);
          return binding?.state !== 'COMMITTED';
        } catch (error) {
          if (
            error instanceof UploadSessionError &&
            error.code === 'SESSION_NOT_FOUND'
          )
            return false;
          throw error;
        }
      })
    );
    return records.filter((_, index) => valid[index]);
  }

  /** A v3 row reserves its declared size even when transport metadata is
   * malformed. An unreadable v1/v2 directory has no durable quota source. */
  private async quotaReservations() {
    const reservations: { ownerSub: string; fileSize: number }[] = [];
    for (const entry of await this.scanSessionEntries()) {
      if (entry.paths.kind === 'project-v3') {
        const binding = await this.intentStore().get(entry.uploadId);
        if (binding) {
          if (binding.storageId !== this.storageId)
            throw new Error(
              'Project upload intent has another storage identity'
            );
          if (
            ['PENDING', 'HASH_BOUND'].includes(binding.state) &&
            this.now() < binding.expiresAt.getTime()
          ) {
            const fileSize = Number(binding.declaredSize);
            if (!Number.isSafeInteger(fileSize) || fileSize <= 0)
              throw new UploadSessionError(
                'SESSION_BUSY',
                'Upload quota cannot be verified.'
              );
            reservations.push({ ownerSub: binding.actorId, fileSize });
          }
        } else if (this.pendingCreates.has(entry.uploadId)) {
          if (!entry.record)
            throw new UploadSessionError(
              'SESSION_BUSY',
              'Upload quota cannot be verified.'
            );
          reservations.push({
            ownerSub: entry.record.ownerSub,
            fileSize: entry.record.fileSize,
          });
        }
      } else if (entry.record) {
        if (this.holdsStorage(entry.record))
          reservations.push({
            ownerSub: entry.record.ownerSub,
            fileSize: entry.record.fileSize,
          });
      } else if (entry.directory) {
        throw new UploadSessionError(
          'SESSION_BUSY',
          'Upload quota cannot be verified.'
        );
      }
    }
    return reservations;
  }

  private holdsStorage(record: SessionRecord) {
    return (
      !this.isExpired(record) &&
      (record.status === UPLOADING ||
        record.status === ASSEMBLING ||
        record.status === PROCESSING ||
        (record.status === FAILED && record.retryable))
    );
  }

  // ------------------------------------------------------------ create ---

  async create(input: {
    patientId: string;
    ownerSub: string;
    fileName: string;
    fileSize: number;
    clientFingerprint?: string;
  }): Promise<UploadSession> {
    return this.createRecord(input);
  }

  /** Project API only; never allocates a Patient row in this phase. */
  async createProject(input: {
    ownerSub: string;
    fileName: string;
    fileSize: number;
    clientFingerprint?: string;
    intent: ProjectSessionIntent;
    transaction: Transaction;
  }): Promise<UploadSession> {
    const { intent: requestedIntent, transaction, ...common } = input;
    const intent = structuredClone(requestedIntent);
    if (!validProjectIntent(intent) || !common.ownerSub) {
      throw new UploadSessionError(
        'INVALID_REQUEST',
        'Invalid project upload intent.'
      );
    }
    const patientId =
      intent.target.kind === 'EXISTING'
        ? intent.target.patientId
        : randomUUID();
    if (!isValidUploadId(patientId)) throw sessionNotFound();
    return this.createRecord({ ...common, patientId }, intent, transaction);
  }

  private async createRecord(
    input: {
      patientId: string;
      ownerSub: string;
      fileName: string;
      fileSize: number;
      clientFingerprint?: string;
    },
    projectIntent?: ProjectSessionIntent,
    transaction?: Transaction
  ): Promise<UploadSession> {
    const extension = requireAllowedExtension(input.fileName);
    const { clientFingerprint } = input;
    if (
      clientFingerprint !== undefined &&
      !CLIENT_FINGERPRINT_RX.test(clientFingerprint)
    ) {
      throw new UploadSessionError(
        'INVALID_REQUEST',
        'clientFingerprint must be 16–128 characters of [A-Za-z0-9_-].'
      );
    }
    const { fileSize } = input;
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
      throw new ArchiveError('CORRUPT_ARCHIVE', 'The archive is empty.');
    }
    if (fileSize > this.config.maxFileBytes) {
      throw new ArchiveError(
        'UPLOAD_TOO_LARGE',
        `The archive exceeds the maximum upload size of ${Math.floor(
          this.config.maxFileBytes / 1024 / 1024
        )} MB.`
      );
    }

    return this.mutex.run(CREATE_LOCK, async () => {
      if (projectIntent) await this.verifyProjectStorage();
      // A peer create transaction can have written its private session file
      // before its intent becomes visible. Count that reservation too.
      const active = await this.quotaReservations();
      if (
        active.filter((r) => r.ownerSub === input.ownerSub).length >=
        this.config.maxActiveSessionsPerUser
      ) {
        throw new UploadSessionError(
          'TOO_MANY_SESSIONS',
          'Too many unfinished uploads. Finish or cancel an existing upload first.'
        );
      }
      const reserved = active.reduce((sum, r) => sum + r.fileSize, 0);
      if (reserved + fileSize > this.config.maxActiveBytesTotal) {
        throw new UploadSessionError(
          'INSUFFICIENT_STORAGE',
          'The server is busy with other uploads. Please try again later.'
        );
      }
      await this.ensureFreeSpace(fileSize);

      const chunkSize = this.config.chunkSizeBytes;
      const uploadId = randomUUID();
      const now = new Date(this.now()).toISOString();
      const record: SessionRecord = {
        ...(projectIntent
          ? { version: 3 as const, projectIntent }
          : { version: 1 as const }),
        uploadId,
        patientId: input.patientId,
        ownerSub: input.ownerSub,
        extension,
        ...(clientFingerprint ? { clientFingerprint } : {}),
        fileSize,
        chunkSize,
        totalChunks: Math.ceil(fileSize / chunkSize),
        status: UPLOADING,
        chunks: {},
        retryable: false,
        createdAt: now,
        updatedAt: now,
        expiresAt: now,
      };
      this.touch(record);
      const paths = this.pathsFor(projectIntent?.projectId, record.version);
      if (record.version === 3) this.pendingCreates.set(uploadId, 'inflight');
      try {
        await mkdir(paths.chunksDir(uploadId), {
          recursive: true,
          mode: 0o700,
        });
        await writeRecord(paths, record);
        if (record.version === 3) {
          if (!transaction)
            throw new Error('Project creation requires a transaction');
          await this.intentStore().create(
            {
              uploadId,
              sessionVersion: 3,
              storageId: await this.verifyProjectStorage(),
              projectId: record.projectIntent.projectId,
              actorId: input.ownerSub,
              actorName: record.projectIntent.ownerName,
              targetKind: record.projectIntent.target.kind,
              patientId: input.patientId,
              newPatientName:
                record.projectIntent.target.kind === 'NEW'
                  ? record.projectIntent.target.name
                  : null,
              newPatientSlug:
                record.projectIntent.target.kind === 'NEW'
                  ? record.projectIntent.target.slug ?? null
                  : null,
              newPatientNotes:
                record.projectIntent.target.kind === 'NEW'
                  ? record.projectIntent.target.notes ?? null
                  : null,
              declaredSize: fileSize,
              archiveExtension: extension,
              state: 'PENDING',
              expiresAt: new Date(record.expiresAt),
            },
            transaction
          );
          if (typeof transaction.afterCommit === 'function')
            transaction.afterCommit(() => {
              this.pendingCreates.delete(uploadId);
            });
          else this.pendingCreates.delete(uploadId); // test transaction stub
        }
      } catch (error) {
        this.pendingCreates.delete(uploadId);
        await removeSessionDir(paths, uploadId).catch(() => undefined);
        rethrowStorageError(error);
      }
      logger.info(
        {
          uploadId,
          ...(record.version === 1 ? { patientId: record.patientId } : {}),
          fileSize,
          totalChunks: record.totalChunks,
        },
        'upload session created'
      );
      return this.toView(record);
    });
  }

  /** Called if the create transaction fails or its commit outcome is unknown.
   * A DB read is required before removing the transport file. */
  async reconcileProjectCreate(uploadId: string) {
    if (!this.pendingCreates.has(uploadId)) return;
    this.pendingCreates.set(uploadId, 'uncertain');
    try {
      await this.verifyProjectStorage();
      const binding = await this.intentStore().get(uploadId);
      if (!binding) await removeSessionDir(this.projectV3Paths, uploadId);
      this.pendingCreates.delete(uploadId);
    } catch (error) {
      logger.error(
        { uploadId, code: entryErrorCode(error) },
        'project upload create reconciliation deferred'
      );
    }
  }

  private async ensureFreeSpace(fileSize: number) {
    let available: number;
    try {
      const fs = await statfs(this.config.rootDir);
      available = Number(fs.bavail) * Number(fs.bsize);
    } catch {
      return; // statfs unsupported: rely on ENOSPC handling
    }
    // Chunks and the assembled archive briefly coexist during assembly.
    if (available < fileSize * 2 + this.config.minFreeDiskBytes) {
      throw new UploadSessionError(
        'INSUFFICIENT_STORAGE',
        'The server does not have enough free storage for this upload.'
      );
    }
  }

  // ------------------------------------------------------------ status ---

  /**
   * Unfinished sessions of a user (uploading, being processed or failed but
   * retryable), most recently active first. Used to resume after the client
   * lost its state, e.g. after a page reload.
   */
  async listForOwner(
    ownerSub: string,
    projectId?: string
  ): Promise<UploadSession[]> {
    const records = (await this.listRecords())
      .filter(
        (record) =>
          record.ownerSub === ownerSub && this.inScope(record, projectId)
      )
      .filter((record) => this.holdsStorage(record));
    // Sessions of deleted patients can never be imported: not offered.
    const alive = await Promise.all(
      records.map((record) => this.patientExists(record))
    );
    return records
      .filter((_record, i) => alive[i])
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((record) => this.toView(record));
  }

  async get(
    uploadId: string,
    ownerSub: string,
    projectId?: string
  ): Promise<UploadSession> {
    let record: SessionRecord;
    try {
      record = await this.loadOwned(uploadId, ownerSub, projectId);
    } catch (error) {
      if (
        projectId === undefined ||
        !isValidUploadId(uploadId) ||
        !(
          error instanceof UploadSessionError &&
          error.code === 'SESSION_NOT_FOUND'
        )
      )
        throw error;
      const committed = await this.intentStore().get(uploadId);
      if (
        !committed ||
        committed.state !== 'COMMITTED' ||
        committed.projectId !== projectId ||
        committed.actorId !== ownerSub
      )
        throw error;
      return this.committedView(committed);
    }
    if (record.version === 3) {
      const committed = await this.intentStore().get(uploadId);
      if (committed?.state === 'COMMITTED')
        return this.committedView(committed);
    }
    return this.toView(record);
  }

  /** Internal D-phase handoff. Reads the authoritative v3 binding and private
   * assembled path without changing intent state or transport lifetime. */
  async projectPlanningArchive(
    uploadId: string,
    ownerSub: string,
    projectId: string
  ) {
    const record = await this.loadOwned(uploadId, ownerSub, projectId);
    if (record.version !== 3) throw sessionNotFound();
    const binding = await this.assertImportBinding(record);
    if (
      !binding ||
      binding.state !== 'HASH_BOUND' ||
      !binding.archiveSha256 ||
      record.sha256 !== binding.archiveSha256
    )
      throw sessionNotFound();
    return { binding, assembledPath: this.projectV3Paths.assembled(uploadId) };
  }

  private committedView(
    binding: import('../../db/models/ProjectImport.model').ProjectImportAttributes
  ): ProjectUploadSession {
    const size = Number(binding.declaredSize);
    return {
      uploadId: binding.uploadId,
      patientId: binding.patientId,
      projectId: binding.projectId,
      targetKind: binding.targetKind,
      status: COMPLETED,
      fileSize: size,
      extension: binding.archiveExtension,
      chunkSize: this.config.chunkSizeBytes,
      totalChunks: Math.ceil(size / this.config.chunkSizeBytes),
      receivedChunks: [],
      missingChunks: [],
      expiresAt:
        binding.committedAt?.toISOString() ?? binding.createdAt.toISOString(),
      retryable: false,
      result: {
        importedImages: binding.receiptImportedImages ?? 0,
        alreadyImported: binding.receiptReusedImages ?? 0,
        series: binding.receiptSeriesCount ?? 0,
        brokenImages: binding.receiptBrokenImages ?? 0,
        skippedFiles: binding.receiptSkippedFiles ?? 0,
      },
    };
  }

  // ------------------------------------------------------------- chunk ---

  /**
   * Stores one chunk. Returns `stored: false` for an idempotent duplicate
   * (same index and checksum); the caller must then discard the body.
   */
  async putChunk(
    input: PutChunkInput
  ): Promise<{ stored: boolean; session: UploadSession }> {
    const record = await this.loadOwned(
      input.uploadId,
      input.ownerSub,
      input.projectId
    );
    if (record.version === 2) {
      throw new UploadSessionError(
        'SESSION_NOT_UPLOADING',
        'This project upload version no longer accepts chunks.'
      );
    }
    if (
      record.version === 3 &&
      (await this.intentStore().get(record.uploadId))?.state !== 'PENDING'
    )
      throw new UploadSessionError(
        'SESSION_NOT_UPLOADING',
        'This project upload no longer accepts chunks.'
      );
    const uploadId = record.uploadId;

    if (
      !INDEX_RX.test(input.index) ||
      Number(input.index) >= record.totalChunks
    ) {
      throw invalidChunk('Chunk index is out of range.');
    }
    const index = Number(input.index);
    if (
      !input.chunkCount ||
      !INDEX_RX.test(input.chunkCount) ||
      Number(input.chunkCount) !== record.totalChunks
    ) {
      throw invalidChunk('Chunk count does not match the upload session.');
    }
    if (!input.sha256 || !SHA256_RX.test(input.sha256)) {
      throw invalidChunk('A valid chunk SHA-256 checksum is required.');
    }
    const sha256 = input.sha256.toLowerCase();
    if (!input.contentLength || !INDEX_RX.test(input.contentLength)) {
      throw new UploadSessionError(
        'LENGTH_REQUIRED',
        'The chunk size (Content-Length) is required.'
      );
    }
    const expectedSize = this.expectedChunkSize(record, index);
    const contentLength = Number(input.contentLength);
    if (contentLength > expectedSize) {
      throw new UploadSessionError(
        'CHUNK_TOO_LARGE',
        'The chunk is larger than expected.'
      );
    }
    if (contentLength !== expectedSize) {
      throw invalidChunk('The chunk has an unexpected size.');
    }
    if (record.status !== UPLOADING) {
      throw new UploadSessionError(
        'SESSION_NOT_UPLOADING',
        'The upload session no longer accepts chunks.'
      );
    }
    const existing = record.chunks[index];
    if (existing === sha256) {
      return { stored: false, session: this.toView(record) };
    }
    if (existing) {
      throw new UploadSessionError(
        'CHUNK_CONFLICT',
        'A different chunk with this index was already uploaded.'
      );
    }
    if (!input.body) throw invalidChunk('The chunk body is missing.');

    const writes = this.chunkWrites.get(uploadId) ?? 0;
    if (writes >= this.config.maxConcurrentChunkWrites) {
      throw new UploadSessionError(
        'TOO_MANY_REQUESTS',
        'Too many chunks are being uploaded in parallel.'
      );
    }
    this.chunkWrites.set(uploadId, writes + 1);

    const temp = this.pathsFor(input.projectId, record.version).incoming(
      uploadId,
      index
    );
    this.incomingFiles.add(temp);
    try {
      await this.receiveBody(input.body, temp, expectedSize, sha256);
      return await this.mutex.run(uploadId, () =>
        (input.commitGuard ?? ((commit) => commit()))(() =>
          this.commitChunk(
            uploadId,
            input.ownerSub,
            input.projectId,
            index,
            sha256,
            temp
          )
        )
      );
    } catch (error) {
      return rethrowStorageError(error);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
      this.incomingFiles.delete(temp);
      const left = (this.chunkWrites.get(uploadId) ?? 1) - 1;
      if (left > 0) this.chunkWrites.set(uploadId, left);
      else this.chunkWrites.delete(uploadId);
    }
  }

  /** Streams the body to `temp`, enforcing the exact size and checksum. */
  private async receiveBody(
    body: AsyncIterable<Uint8Array>,
    temp: string,
    expectedSize: number,
    sha256: string
  ) {
    const hash = createHash('sha256');
    const handle = await open(temp, 'wx', 0o600);
    let size = 0;
    try {
      for await (const part of body) {
        size += part.byteLength;
        if (size > expectedSize) {
          throw new UploadSessionError(
            'CHUNK_TOO_LARGE',
            'The chunk is larger than expected.'
          );
        }
        hash.update(part);
        await handle.write(part);
      }
    } finally {
      await handle.close();
    }
    if (size !== expectedSize) {
      throw invalidChunk('The chunk upload was incomplete.');
    }
    if (hash.digest('hex') !== sha256) {
      throw new UploadSessionError(
        'CHUNK_CHECKSUM_MISMATCH',
        'The chunk checksum does not match its content.'
      );
    }
  }

  private async commitChunk(
    uploadId: string,
    ownerSub: string,
    projectId: string | undefined,
    index: number,
    sha256: string,
    temp: string
  ) {
    const record = await this.loadOwned(uploadId, ownerSub, projectId);
    if (
      record.version === 3 &&
      (await this.intentStore().get(record.uploadId))?.state !== 'PENDING'
    )
      throw new UploadSessionError(
        'SESSION_NOT_UPLOADING',
        'This project upload no longer accepts chunks.'
      );
    if (record.status !== UPLOADING) {
      throw new UploadSessionError(
        'SESSION_NOT_UPLOADING',
        'The upload session no longer accepts chunks.'
      );
    }
    const existing = record.chunks[index];
    if (existing === sha256)
      return { stored: false, session: this.toView(record) };
    if (existing) {
      throw new UploadSessionError(
        'CHUNK_CONFLICT',
        'A different chunk with this index was already uploaded.'
      );
    }
    const paths = this.pathsFor(projectId, record.version);
    const target = paths.chunk(uploadId, index);
    try {
      await link(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A file not referenced by the record (e.g. crash before the record
      // was written) is stale; the record is the source of truth.
      await rm(target, { force: true });
      await link(temp, target);
    }
    record.chunks[index] = sha256;
    if (record.version === 3) {
      const at = this.now();
      const expiresAt = new Date(at + this.config.sessionTtlMs);
      if (!(await this.intentStore().renew(uploadId, new Date(at), expiresAt)))
        throw new UploadSessionError(
          'SESSION_NOT_UPLOADING',
          'This project upload is no longer active.'
        );
      record.updatedAt = new Date(at).toISOString();
      record.expiresAt = expiresAt.toISOString();
    } else this.touch(record);
    await writeRecord(paths, record);
    return { stored: true, session: this.toView(record) };
  }

  // ---------------------------------------------------------- complete ---

  /** #101.2: publication is intentionally unavailable until the scoped
   * transaction/receipt implementation exists. Never call legacy ingestion. */
  async completeProject(
    uploadId: string,
    ownerSub: string,
    projectId: string
  ): Promise<UploadSession> {
    await this.get(uploadId, ownerSub, projectId);
    const historical = await readRecord(this.projectPaths, uploadId);
    if (
      historical?.version === 2 &&
      historical.ownerSub === ownerSub &&
      historical.projectIntent.projectId === projectId
    )
      throw new UploadSessionError(
        'PROJECT_IMPORT_NOT_READY',
        'Project import publication is not available yet.'
      );
    const committed = await this.intentStore().get(uploadId);
    if (
      committed?.state === 'COMMITTED' &&
      committed.projectId === projectId &&
      committed.actorId === ownerSub
    )
      return this.committedView(committed);
    throw new UploadSessionError(
      'PROJECT_IMPORT_NOT_READY',
      'Project import publication is not available yet.'
    );
  }

  /**
   * Starts assembly + import in the background once all chunks are stored.
   * Idempotent: repeated calls return the current state.
   */
  async complete(uploadId: string, ownerSub: string): Promise<UploadSession> {
    await this.loadOwned(uploadId, ownerSub);
    return this.mutex.run(uploadId.toLowerCase(), async () => {
      const record = await this.loadOwned(uploadId, ownerSub);
      const id = record.uploadId;
      if (record.status === FAILED && !record.retryable) {
        return this.toView(record);
      }
      if (
        record.status === ASSEMBLING ||
        record.status === PROCESSING ||
        record.status === COMPLETED
      ) {
        return this.toView(record);
      }
      if (record.status === UPLOADING) {
        const { missingChunks } = this.toView(record);
        if (missingChunks.length) {
          throw new UploadSessionError(
            'CHUNKS_MISSING',
            'Not all chunks have been uploaded.',
            { missingChunks }
          );
        }
      }
      if (!(await tryAcquireLock(this.paths, id))) {
        return this.toView(record);
      }
      record.status = ASSEMBLING;
      record.retryable = false;
      delete record.error;
      this.touch(record);
      try {
        await writeRecord(this.paths, record);
      } catch (error) {
        await releaseLock(this.paths, id);
        throw error;
      }
      const job = this.runJob(id).finally(() => this.jobs.delete(id));
      this.jobs.set(id, job);
      return this.toView(record);
    });
  }

  private async update(
    uploadId: string,
    change: (record: SessionRecord) => void
  ): Promise<SessionRecord> {
    return this.mutex.run(uploadId, async () => {
      const record = await readRecord(this.paths, uploadId);
      if (!record) throw sessionNotFound();
      change(record);
      await writeRecord(this.paths, record);
      return record;
    });
  }

  private async deleteSessionData(uploadId: string) {
    await rm(this.paths.assembled(uploadId), { force: true });
    await rm(this.paths.assembling(uploadId), { force: true });
    await rm(this.paths.chunksDir(uploadId), { recursive: true, force: true });
  }

  private async runJob(uploadId: string) {
    const assembledPath = this.paths.assembled(uploadId);
    try {
      let record = await readRecord(this.paths, uploadId);
      if (!record) return;
      // Defense in depth: a scoped session must never enter legacy ingestion.
      if (record.version !== 1)
        throw new Error('Project import publication is unavailable.');

      if (!(await exists(assembledPath)) || !record.sha256) {
        const current = record;
        const assembly = await withPhase('assemble', () =>
          this.assemble(current)
        );
        if (!assembly.ok) {
          // Chunks vanished or were damaged on disk: ask the client to
          // upload them again instead of failing the whole upload.
          await this.update(uploadId, (r) => {
            for (const bad of assembly.badChunks) delete r.chunks[bad];
            r.status = UPLOADING;
            r.error = {
              code: 'CHUNKS_MISSING',
              message:
                'Some chunks were missing or damaged on the server and must be uploaded again.',
            };
            this.touch(r);
          });
          logger.warn(
            { uploadId, badChunks: assembly.badChunks.length },
            'upload session chunks must be re-uploaded'
          );
          return;
        }
        await rm(this.paths.chunksDir(uploadId), {
          recursive: true,
          force: true,
        });
        record = await this.update(uploadId, (r) => {
          r.sha256 = assembly.sha256;
          r.status = PROCESSING;
          this.touch(r);
        });
      } else {
        record = await this.update(uploadId, (r) => {
          r.status = PROCESSING;
          this.touch(r);
        });
      }

      if (!(await this.deps.patientExists(record.patientId))) {
        throw new PermanentUploadError(
          'PATIENT_NOT_FOUND',
          'The patient for this upload no longer exists.'
        );
      }
      const result = await this.deps.importArchive({
        uploadId,
        patientId: record.patientId,
        archivePath: assembledPath,
        extension: record.extension,
        size: record.fileSize,
        sha256: record.sha256 as string,
      });
      await this.deleteSessionData(uploadId);
      await this.update(uploadId, (r) => {
        r.status = COMPLETED;
        r.result = result;
        r.retryable = false;
        delete r.error;
        this.touch(r, this.config.finishedRetentionMs);
      });
      logger.info({ uploadId, ...result }, 'upload session completed');
    } catch (error) {
      await this.failJob(uploadId, error);
    } finally {
      await releaseLock(this.paths, uploadId);
    }
  }

  private async failJob(uploadId: string, error: unknown) {
    const permanent = toPermanentError(error);
    if (permanent) {
      logger.warn(
        {
          uploadId,
          code: permanent.code,
          cause: isArchiveError(error) ? error.cause : undefined,
        },
        'upload session rejected'
      );
      await this.deleteSessionData(uploadId).catch(() => undefined);
    } else {
      logger.error(error, 'upload session processing failed');
    }
    await this.update(uploadId, (r) => {
      r.status = FAILED;
      r.retryable = !permanent;
      r.error = permanent
        ? { code: permanent.code, message: permanent.message }
        : {
            code: 'PROCESSING_FAILED',
            message:
              'The archive could not be processed because of a server error. Please retry.',
          };
      this.touch(
        r,
        permanent ? this.config.finishedRetentionMs : this.config.sessionTtlMs
      );
    }).catch((e) => logger.error(e, 'upload session state update failed'));
  }

  /** Concatenates chunks in index order, re-verifying every checksum. */
  private async assemble(
    record: SessionRecord
  ): Promise<
    { ok: true; sha256: string } | { ok: false; badChunks: number[] }
  > {
    const uploadId = record.uploadId;
    const temp = this.paths.assembling(uploadId);
    const whole = createHash('sha256');
    const badChunks: number[] = [];
    let total = 0;
    const handle = await open(temp, 'w', 0o600);
    try {
      for (let index = 0; index < record.totalChunks; index++) {
        const expected = record.chunks[index];
        if (!expected) {
          badChunks.push(index);
          continue;
        }
        const chunkHash = createHash('sha256');
        let size = 0;
        try {
          for await (const part of createReadStream(
            this.paths.chunk(uploadId, index)
          ) as AsyncIterable<Buffer>) {
            size += part.length;
            chunkHash.update(part);
            whole.update(part);
            await handle.write(part);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          badChunks.push(index);
          continue;
        }
        if (
          chunkHash.digest('hex') !== expected ||
          size !== this.expectedChunkSize(record, index)
        ) {
          badChunks.push(index);
        }
        total += size;
      }
    } finally {
      await handle.close();
    }
    if (badChunks.length || total !== record.fileSize) {
      await rm(temp, { force: true });
      return { ok: false, badChunks };
    }
    await rename(temp, this.paths.assembled(uploadId));
    return { ok: true, sha256: whole.digest('hex') };
  }

  // ------------------------------------------------------------ cancel ---

  async cancel(uploadId: string, ownerSub: string, projectId?: string) {
    await this.loadOwned(uploadId, ownerSub, projectId);
    await this.mutex.run(uploadId.toLowerCase(), async () => {
      const record = await this.loadOwned(uploadId, ownerSub, projectId);
      if (
        record.status === ASSEMBLING ||
        record.status === PROCESSING ||
        this.jobs.has(record.uploadId)
      ) {
        throw new UploadSessionError(
          'SESSION_BUSY',
          'The archive is already being processed and cannot be cancelled.'
        );
      }
      if (
        record.version === 3 &&
        !(await this.intentStore().close(record.uploadId, 'CANCELLED'))
      ) {
        throw new UploadSessionError(
          'SESSION_BUSY',
          'The import has already been finalized.'
        );
      }
      await removeSessionDir(
        this.pathsFor(projectId, record.version),
        record.uploadId
      );
      logger.info({ uploadId: record.uploadId }, 'upload session cancelled');
    });
  }

  /**
   * Removes all unfinished sessions of a patient (used when the patient is
   * trashed or deleted). Sessions being assembled/imported are left alone:
   * their import fails cleanly because the patient no longer exists.
   * Returns the number of removed sessions.
   */
  async cancelForPatient(patientId: string): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.config.rootDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const uploadId of names.filter(isValidUploadId)) {
      await this.mutex.run(uploadId, async () => {
        const record = await readRecord(this.paths, uploadId);
        if (
          !record ||
          record.version !== 1 ||
          record.patientId !== patientId ||
          this.jobs.has(uploadId) ||
          record.status === ASSEMBLING ||
          record.status === PROCESSING
        ) {
          return;
        }
        await removeSessionDir(this.paths, uploadId);
        removed += 1;
      });
    }
    if (removed) {
      logger.info(
        { patientId, removed },
        'upload sessions removed for deleted patient'
      );
    }
    return removed;
  }

  // ----------------------------------------------------------- cleanup ---

  /**
   * Deletes expired/finished sessions and stale partial chunks, and recovers
   * sessions whose assembly/import was interrupted by a restart.
   */
  async cleanup() {
    if (this.deps.importIntents) await this.verifyProjectStorage(true);
    let detailedWarnings = 0;
    const warn: CleanupWarning = (uploadId, message, code) => {
      if (detailedWarnings++ >= 5) return;
      logger.warn({ uploadId, ...(code ? { code } : {}) }, message);
    };
    for (const paths of [this.paths, this.projectPaths, this.projectV3Paths]) {
      const root =
        paths.kind === 'project'
          ? path.join(paths.rootDir, 'project-v2')
          : paths.kind === 'project-v3'
          ? path.join(paths.rootDir, 'project-v3')
          : paths.rootDir;
      const names =
        paths.kind === 'project-v3'
          ? await readdir(root)
          : await readdir(root).catch(() => []);
      for (const name of names.filter(isValidUploadId)) {
        try {
          await this.mutex.run(name, () =>
            this.cleanupSession(name, paths, warn)
          );
        } catch (error) {
          if (!isLocalEntryError(error)) throw error;
          if (this.deps.importIntents) await this.verifyProjectStorage(true);
          warn(
            name,
            'upload session entry is unreadable',
            entryErrorCode(error)
          );
        }
      }
    }
    if (this.deps.importIntents) await this.expireOrphanIntents(warn);
  }

  /** A missing v3 directory cannot be reconstructed from its DB row. */
  private async expireOrphanIntents(warn: CleanupWarning) {
    const store = this.intentStore();
    const cutoff = new Date(this.now());
    const candidates = await store.listOpenBefore(
      cutoff,
      this.orphanScanCursor,
      100
    );
    for (const candidate of candidates) {
      if (candidate.storageId !== this.storageId)
        throw new Error('Project upload intent has another storage identity');
      if (
        this.pendingCreates.has(candidate.uploadId) ||
        (this.chunkWrites.get(candidate.uploadId) ?? 0) > 0 ||
        this.jobs.has(candidate.uploadId)
      ) {
        this.orphanScanCursor = candidate;
        continue;
      }
      try {
        const entry = await (this.deps.lstatProjectEntry ?? lstat)(
          this.projectV3Paths.dir(candidate.uploadId)
        );
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          warn(candidate.uploadId, 'project upload entry is malformed');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          await this.verifyProjectStorage(true);
          await store.expireIfDue(candidate.uploadId, cutoff);
        } else {
          if (!isLocalEntryError(error)) throw error;
          await this.verifyProjectStorage(true);
          warn(
            candidate.uploadId,
            'project upload entry could not be checked',
            entryErrorCode(error)
          );
        }
      }
      this.orphanScanCursor = candidate;
    }
    if (candidates.length < 100) this.orphanScanCursor = undefined;
  }

  private async expireImportIfOpen(uploadId: string, dueOnly = false) {
    const binding = await this.intentStore().get(uploadId);
    if (
      !binding ||
      ['COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(binding.state)
    )
      return true;
    return dueOnly
      ? this.intentStore().expireIfDue(uploadId, new Date(this.now()))
      : this.intentStore().close(uploadId, 'EXPIRED');
  }

  private async cleanupSession(
    uploadId: string,
    paths: SessionPaths,
    warn: CleanupWarning
  ) {
    if (this.jobs.has(uploadId) || (this.chunkWrites.get(uploadId) ?? 0) > 0)
      return;
    const pending = this.pendingCreates.get(uploadId);
    if (pending === 'inflight') return;
    if (pending === 'uncertain') {
      await this.reconcileProjectCreate(uploadId);
      if (this.pendingCreates.has(uploadId)) return;
    }
    const dir = paths.dir(uploadId);
    const entry = await (paths.kind === 'project-v3'
      ? this.deps.lstatProjectEntry ?? lstat
      : lstat)(dir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) return;
    if (
      paths.kind === 'project-v3' &&
      (!entry.isDirectory() || entry.isSymbolicLink())
    ) {
      warn(uploadId, 'project upload entry is malformed');
      return;
    }
    const record = await (this.deps.readSessionRecord ?? readRecord)(
      paths,
      uploadId
    );
    if (!record) {
      // Unreadable or half-created session directory.
      if (this.now() - entry.mtimeMs > this.config.sessionTtlMs) {
        if (
          paths.kind === 'project-v3' &&
          !(await this.expireImportIfOpen(uploadId, true))
        )
          return;
        warn(uploadId, 'upload session metadata is unavailable');
      }
      return;
    }

    if (record.version === 3) {
      const binding = await this.intentStore().get(uploadId);
      if (!binding) {
        // A filesystem create may have survived a failed DB transaction.
        await removeSessionDir(paths, uploadId);
        return;
      }
      try {
        await this.assertImportBinding(record, true);
      } catch (error) {
        if (
          !(
            error instanceof UploadSessionError &&
            error.code === 'SESSION_NOT_FOUND'
          )
        )
          throw error;
        // Modified private metadata is unreadable; normal expiry reclaims it.
        if (
          this.now() - (await stat(dir)).mtimeMs > this.config.sessionTtlMs &&
          (await this.expireImportIfOpen(uploadId, true))
        )
          warn(uploadId, 'project upload metadata does not match intent');
        return;
      }
    }

    // After a restart no job owns this session. Expiration takes precedence
    // over recovery so abandoned processing cannot reserve storage forever.
    if (
      record.version === 3
        ? this.now() >= Date.parse(record.expiresAt)
        : this.now() > Date.parse(record.expiresAt)
    ) {
      if (record.version === 3) {
        if (!(await this.expireImportIfOpen(uploadId, true))) return;
      }
      await removeSessionDir(paths, uploadId);
      return;
    }

    if (record.status === ASSEMBLING || record.status === PROCESSING) {
      // No job runs in this process: it was interrupted by a restart.
      await rm(paths.assembling(uploadId), { force: true });
      const assembled = await exists(paths.assembled(uploadId));
      if (assembled && record.sha256) {
        record.status = FAILED;
        record.retryable = true;
        record.error = {
          code: 'INTERRUPTED',
          message: 'Processing was interrupted. Please retry.',
        };
      } else {
        // Chunks are only deleted after a successful assembly.
        await rm(paths.assembled(uploadId), { force: true });
        record.status = UPLOADING;
      }
      if (record.version === 3) {
        const at = this.now();
        const expiresAt = new Date(at + this.config.sessionTtlMs);
        if (
          !(await this.intentStore().renew(uploadId, new Date(at), expiresAt))
        )
          return;
        record.updatedAt = new Date(at).toISOString();
        record.expiresAt = expiresAt.toISOString();
      } else this.touch(record);
      await writeRecord(paths, record);
      await releaseLock(paths, uploadId);
      warn(uploadId, 'interrupted upload session recovered');
      return;
    }

    // The patient was deleted (e.g. before sessions were removed on delete):
    // the upload can never be imported. Only a definite "no" removes data.
    let patientExists: boolean;
    try {
      patientExists = await this.patientExists(record);
    } catch {
      warn(uploadId, 'upload session patient check is unavailable');
      return;
    }
    if (!patientExists) {
      if (record.version === 3 && !(await this.expireImportIfOpen(uploadId)))
        return;
      await removeSessionDir(paths, uploadId);
      logger.info({ uploadId }, 'removed upload session of a deleted patient');
      return;
    }

    if (record.status === UPLOADING) {
      const chunksDir = paths.chunksDir(uploadId);
      for (const file of await readdir(chunksDir).catch(() => [])) {
        const full = path.join(chunksDir, file);
        if (!file.startsWith('.incoming-') || this.incomingFiles.has(full)) {
          continue;
        }
        const info = await stat(full).catch(() => null);
        if (info && this.now() - info.mtimeMs > this.config.incomingMaxAgeMs) {
          await rm(full, { force: true });
        }
      }
    }
  }
}
