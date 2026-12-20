import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Transaction } from 'sequelize';
import type { ProjectImportAttributes } from '../../db/models/ProjectImport.model';
import { UploadSessionStatus, type UploadSessionResult } from '@libs/schemas';
import { ArchiveError } from '../archive/archive.errors';
import { logger } from '../logger.service';
import type { UploadSessionConfig } from './upload-session.config';
import {
  UploadSessionService,
  type ImportArchiveRequest,
  type UploadSessionDeps,
} from './upload-session.service';
import { readRecord } from './upload-session.store';

jest.mock('../logger.service', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const OWNER = 'user-a';
const PATIENT = '11111111-1111-4111-8111-111111111111';
const CHUNK = 10;
const RESULT: UploadSessionResult = {
  importedImages: 3,
  alreadyImported: 0,
  series: 1,
  brokenImages: 0,
  skippedFiles: 0,
};

let root: string;
let now: number;
let service: UploadSessionService;
let imported: { request: ImportArchiveRequest; bytes: Buffer }[];
let importImpl: (request: ImportArchiveRequest) => Promise<UploadSessionResult>;
let patientExists: boolean;
/** Patients that no longer exist (or `Error` to simulate a DB failure). */
let deletedPatients: Set<string>;
let patientCheckError: Error | undefined;
let intents: Map<string, ProjectImportAttributes>;
let intentScanError: Error | undefined;
let intentGetError: Error | undefined;
let projectEntryErrors: Map<string, string>;

const fakeIntents = {
  create: async (
    input: import('../project-import-intent.service').ImportIntentInput
  ) => {
    intents.set(input.uploadId, {
      ...input,
      archiveSha256: null,
      receiptImportedImages: null,
      receiptReusedImages: null,
      receiptSeriesCount: null,
      receiptBrokenImages: null,
      receiptSkippedFiles: null,
      archiveStorageKey: null,
      createdAt: new Date(now),
      hashBoundAt: null,
      committedAt: null,
      closedAt: null,
    });
  },
  get: async (uploadId: string) => {
    if (intentGetError) throw intentGetError;
    return intents.get(uploadId) ?? null;
  },
  storageIds: async () => [
    ...new Set([...intents.values()].map((intent) => intent.storageId)),
  ],
  renew: async (uploadId: string, at: Date, expiresAt: Date) => {
    const intent = intents.get(uploadId);
    if (
      !intent ||
      !['PENDING', 'HASH_BOUND'].includes(intent.state) ||
      intent.expiresAt.getTime() <= at.getTime() ||
      expiresAt.getTime() < intent.expiresAt.getTime()
    )
      return false;
    intents.set(uploadId, { ...intent, expiresAt });
    return true;
  },
  expireIfDue: async (uploadId: string, at: Date) => {
    const intent = intents.get(uploadId);
    if (!intent) return false;
    if (
      ['COMMITTED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(intent.state)
    )
      return true;
    if (intent.expiresAt.getTime() > at.getTime()) return false;
    return fakeIntents.close(uploadId, 'EXPIRED');
  },
  listOpenBefore: async (
    cutoff: Date,
    after:
      | import('../project-import-intent.service').ImportIntentScanCursor
      | undefined,
    limit: number
  ) => {
    if (intentScanError) throw intentScanError;
    return [...intents.values()]
      .filter(
        (intent) =>
          ['PENDING', 'HASH_BOUND'].includes(intent.state) &&
          intent.expiresAt.getTime() <= cutoff.getTime() &&
          (!after ||
            intent.expiresAt.getTime() > Date.parse(after.expiresAt) ||
            (intent.expiresAt.getTime() === Date.parse(after.expiresAt) &&
              intent.uploadId > after.uploadId))
      )
      .sort(
        (a, b) =>
          a.expiresAt.getTime() - b.expiresAt.getTime() ||
          a.uploadId.localeCompare(b.uploadId)
      )
      .slice(0, limit)
      .map(({ uploadId, expiresAt, storageId }) => ({
        uploadId,
        expiresAt: expiresAt.toISOString(),
        storageId,
      }));
  },
  close: async (uploadId: string, state: 'CANCELLED' | 'EXPIRED') => {
    const intent = intents.get(uploadId);
    if (!intent || intent.state === 'COMMITTED') return false;
    intents.set(uploadId, {
      ...intent,
      state,
      closedAt: new Date(now),
      newPatientName: null,
      newPatientSlug: null,
      newPatientNotes: null,
    });
    return true;
  },
};

const config = (overrides: Partial<UploadSessionConfig> = {}) => ({
  rootDir: root,
  chunkSizeBytes: CHUNK,
  maxFileBytes: 1000,
  maxActiveSessionsPerUser: 3,
  maxActiveBytesTotal: 10_000,
  sessionTtlMs: 60_000,
  finishedRetentionMs: 10_000,
  incomingMaxAgeMs: 5_000,
  cleanupIntervalMs: 60_000,
  maxConcurrentChunkWrites: 4,
  minFreeDiskBytes: 0,
  ...overrides,
});

describe('malformed session availability and conservative quotas', () => {
  const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const roomy = {
    maxActiveSessionsPerUser: 20,
    maxActiveBytesTotal: 100_000,
  };
  const projectSession = (ownerSub: string) =>
    service.createProject({
      transaction: {} as Transaction,
      ownerSub,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId,
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
  const makeSession = async (
    namespace: 'legacy' | 'project-v2' | 'project-v3',
    ownerSub: string
  ) => {
    if (namespace === 'legacy')
      return service.create({
        patientId: PATIENT,
        ownerSub,
        fileName: 'synthetic.zip',
        fileSize: FILE.length,
      });
    const source = await projectSession(
      namespace === 'project-v2' ? `source-${randomUUID()}` : ownerSub
    );
    if (namespace === 'project-v3') return source;
    const uploadId = randomUUID();
    const sourceRecord = JSON.parse(
      await readFile(
        path.join(root, 'project-v3', source.uploadId, 'session.json'),
        'utf8'
      )
    );
    const directory = path.join(root, 'project-v2', uploadId);
    await mkdir(path.join(directory, 'chunks'), { recursive: true });
    await writeFile(
      path.join(directory, 'session.json'),
      JSON.stringify({
        ...sourceRecord,
        uploadId,
        ownerSub,
        version: 2,
      })
    );
    return { uploadId };
  };
  const sessionDirectory = (
    namespace: 'legacy' | 'project-v2' | 'project-v3',
    uploadId: string
  ) =>
    namespace === 'legacy'
      ? path.join(root, uploadId)
      : path.join(root, namespace, uploadId);

  it.each([
    ['legacy', 'directory'],
    ['legacy', 'invalid'],
    ['legacy', 'missing'],
    ['legacy', 'unreadable'],
    ['project-v2', 'directory'],
    ['project-v2', 'invalid'],
    ['project-v2', 'missing'],
    ['project-v2', 'unreadable'],
    ['project-v3', 'directory'],
    ['project-v3', 'invalid'],
    ['project-v3', 'missing'],
    ['project-v3', 'unreadable'],
  ] as const)(
    '%s isolates a %s record for listing and applies safe quotas',
    async (namespace, fault) => {
      service = createService(roomy);
      await service.init();
      const before = await makeSession(namespace, OWNER);
      const bad = await makeSession(namespace, OWNER);
      const after = await makeSession(namespace, OWNER);
      const other = await makeSession(namespace, 'other-user');
      const recordPath = path.join(
        sessionDirectory(namespace, bad.uploadId),
        'session.json'
      );
      if (fault === 'directory') {
        await rm(recordPath);
        await mkdir(recordPath);
      } else if (fault === 'invalid') {
        await writeFile(recordPath, '{invalid');
      } else if (fault === 'missing') {
        await rm(recordPath);
      } else {
        service = createService(roomy, {
          readSessionRecord: async (paths, uploadId) => {
            if (uploadId === bad.uploadId)
              throw Object.assign(new Error('Synthetic unreadable record'), {
                code: 'EACCES',
              });
            return readRecord(paths, uploadId);
          },
        });
        await service.init();
      }
      if (fault !== 'unreadable') {
        service = createService(roomy);
        await service.init();
      }
      await service.cleanup();
      const scope = namespace === 'legacy' ? undefined : projectId;
      const mine = await service.listForOwner(OWNER, scope);
      expect(mine.map((session) => session.uploadId).sort()).toEqual(
        [before.uploadId, after.uploadId].sort()
      );
      const theirs = await service.listForOwner('other-user', scope);
      expect(theirs.map((session) => session.uploadId)).toEqual([
        other.uploadId,
      ]);
      const direct = service.get(bad.uploadId, OWNER, scope);
      const intruder = service.get(bad.uploadId, 'intruder', scope);
      if (fault === 'unreadable') {
        await expect(direct).rejects.toMatchObject({ code: 'EACCES' });
        await expect(intruder).rejects.toMatchObject({ code: 'EACCES' });
      } else {
        await expectCode(direct, 'SESSION_NOT_FOUND');
        await expectCode(intruder, 'SESSION_NOT_FOUND');
      }
      if (namespace === 'project-v3') {
        expect(intents.get(bad.uploadId)?.state).toBe('PENDING');
        await expect(makeSession('legacy', 'new-user')).resolves.toBeDefined();
        await expect(projectSession('new-user')).resolves.toBeDefined();
      } else {
        await expectCode(makeSession('legacy', 'new-user'), 'SESSION_BUSY');
        await expectCode(projectSession('new-user'), 'SESSION_BUSY');
      }
      expect(
        await stat(sessionDirectory(namespace, bad.uploadId))
      ).toBeDefined();
      if (fault === 'directory')
        expect((await stat(recordPath)).isDirectory()).toBe(true);
      if (fault === 'invalid')
        expect(await readFile(recordPath, 'utf8')).toBe('{invalid');
    }
  );

  it.each(['legacy', 'project-v2'] as const)(
    '%s rejects a structurally inconsistent size instead of releasing quota',
    async (namespace) => {
      const session = await makeSession(namespace, OWNER);
      const metadata = path.join(
        sessionDirectory(namespace, session.uploadId),
        'session.json'
      );
      const record = JSON.parse(await readFile(metadata, 'utf8'));
      await writeFile(metadata, JSON.stringify({ ...record, fileSize: 1 }));
      await expectCode(makeSession('legacy', 'other-user'), 'SESSION_BUSY');
      await expectCode(
        service.get(
          session.uploadId,
          OWNER,
          namespace === 'legacy' ? undefined : projectId
        ),
        'SESSION_NOT_FOUND'
      );
      expect(await readFile(metadata, 'utf8')).toContain('"fileSize":1');
    }
  );
});

const createService = (
  overrides: Partial<UploadSessionConfig> = {},
  depsOverride: Partial<UploadSessionDeps> = {}
) =>
  new UploadSessionService(config(overrides), {
    importArchive: (request) => importImpl(request),
    patientExists: async (id) => {
      if (patientCheckError) throw patientCheckError;
      return patientExists && !deletedPatients.has(id);
    },
    importIntents: fakeIntents,
    now: () => now,
    lstatProjectEntry: async (entry) => {
      const code = projectEntryErrors.get(path.basename(entry.toString()));
      if (code)
        throw Object.assign(new Error('Synthetic storage fault'), { code });
      return lstat(entry);
    },
    ...depsOverride,
  });

const linkDirectory = (target: string, link: string) =>
  symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
const legacySessionIds = async () =>
  (await readdir(root)).filter((name) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)
  );

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'childbex-sessions-'));
  now = Date.parse('2026-01-01T00:00:00Z');
  imported = [];
  patientExists = true;
  deletedPatients = new Set();
  patientCheckError = undefined;
  intents = new Map();
  intentScanError = undefined;
  intentGetError = undefined;
  projectEntryErrors = new Map();
  importImpl = async (request) => {
    imported.push({ request, bytes: await readFile(request.archivePath) });
    return RESULT;
  };
  service = createService();
  await service.init();
});

afterEach(async () => {
  await service.whenIdle();
  await rm(root, { recursive: true, force: true });
});

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function* bodyOf(...parts: Buffer[]) {
  for (const part of parts) yield new Uint8Array(part);
}

// 25 bytes -> chunks of 10, 10, 5.
const FILE = Buffer.from('synthetic-archive-bytes!!');
const chunkOf = (index: number) =>
  FILE.subarray(index * CHUNK, Math.min(FILE.length, (index + 1) * CHUNK));

const createSession = (fileName = 'study.tar.gz', fileSize = FILE.length) =>
  service.create({ patientId: PATIENT, ownerSub: OWNER, fileName, fileSize });

const put = (
  uploadId: string,
  index: number,
  overrides: Partial<Parameters<UploadSessionService['putChunk']>[0]> = {}
) => {
  const data = chunkOf(index);
  return service.putChunk({
    uploadId,
    ownerSub: OWNER,
    index: String(index),
    chunkCount: '3',
    sha256: sha(data),
    contentLength: String(data.length),
    body: bodyOf(data),
    ...overrides,
  });
};

const uploadAll = async (uploadId: string, order = [0, 1, 2]) => {
  for (const index of order) await put(uploadId, index);
};

const expectCode = async (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ code });

const sessionFiles = async (uploadId: string) =>
  (await readdir(path.join(root, uploadId, 'chunks')).catch(() => [])).sort();

describe('create', () => {
  it('creates a session with server-defined chunking', async () => {
    const session = await createSession();
    expect(session).toMatchObject({
      patientId: PATIENT,
      status: UploadSessionStatus.UPLOADING,
      fileSize: 25,
      chunkSize: CHUNK,
      totalChunks: 3,
      receivedChunks: [],
      missingChunks: [0, 1, 2],
    });
    const record = JSON.parse(
      await readFile(path.join(root, session.uploadId, 'session.json'), 'utf8')
    );
    // The client file name is never stored.
    expect(JSON.stringify(record)).not.toContain('study');
    expect(record.extension).toBe('.tar.gz');
  });

  it.each([
    ['study.rar', /RAR/],
    ['study.7z', /7z/],
    ['study.pdf', /Unsupported archive type/],
  ])('rejects %s before any upload', async (fileName, message) => {
    const promise = createSession(fileName);
    await expectCode(promise, 'UNSUPPORTED_FORMAT');
    await expect(promise).rejects.toThrow(message);
  });

  it('rejects files above the final archive size limit', async () => {
    await expectCode(createSession('a.zip', 1001), 'UPLOAD_TOO_LARGE');
  });

  it('limits unfinished sessions per user', async () => {
    await createSession();
    await createSession();
    await createSession();
    await expectCode(createSession(), 'TOO_MANY_SESSIONS');
    // Other users are not affected.
    await expect(
      service.create({
        patientId: PATIENT,
        ownerSub: 'user-b',
        fileName: 'a.zip',
        fileSize: 25,
      })
    ).resolves.toBeDefined();
  });

  it('limits the total size of unfinished sessions', async () => {
    service = createService({ maxActiveBytesTotal: 40 });
    await createSession();
    await expectCode(createSession(), 'INSUFFICIENT_STORAGE');
  });
});

describe('putChunk validation', () => {
  let uploadId: string;
  beforeEach(async () => {
    ({ uploadId } = await createSession());
  });

  it.each([
    [
      'an unknown upload id',
      { uploadId: '22222222-2222-4222-8222-222222222222' },
      'SESSION_NOT_FOUND',
    ],
    ['a malformed upload id', { uploadId: '../../etc' }, 'SESSION_NOT_FOUND'],
    ["another user's session", { ownerSub: 'user-b' }, 'SESSION_NOT_FOUND'],
    ['an index out of range', { index: '3' }, 'INVALID_CHUNK'],
    ['a negative index', { index: '-1' }, 'INVALID_CHUNK'],
    ['a non-canonical index', { index: '01' }, 'INVALID_CHUNK'],
    ['a wrong chunk count', { chunkCount: '4' }, 'INVALID_CHUNK'],
    ['a missing chunk count', { chunkCount: null }, 'INVALID_CHUNK'],
    ['a missing checksum', { sha256: null }, 'INVALID_CHUNK'],
    ['a malformed checksum', { sha256: 'abc' }, 'INVALID_CHUNK'],
    ['a missing Content-Length', { contentLength: null }, 'LENGTH_REQUIRED'],
    [
      'a Content-Length above the chunk size',
      { contentLength: '11' },
      'CHUNK_TOO_LARGE',
    ],
    [
      'a Content-Length below the chunk size',
      { contentLength: '9' },
      'INVALID_CHUNK',
    ],
  ] as const)('rejects %s', async (_label, overrides, code) => {
    await expectCode(put(uploadId, 0, overrides), code);
    expect(await sessionFiles(uploadId)).toEqual([]);
  });

  it('rejects a body longer than declared and removes the partial file', async () => {
    const data = chunkOf(0);
    await expectCode(
      put(uploadId, 0, { body: bodyOf(data, Buffer.from('extra')) }),
      'CHUNK_TOO_LARGE'
    );
    expect(await sessionFiles(uploadId)).toEqual([]);
  });

  it('rejects a truncated body (interrupted upload) and removes the partial file', async () => {
    await expectCode(
      put(uploadId, 0, { body: bodyOf(chunkOf(0).subarray(0, 4)) }),
      'INVALID_CHUNK'
    );
    expect(await sessionFiles(uploadId)).toEqual([]);
  });

  it('removes the partial file when the connection aborts mid-body', async () => {
    async function* aborted() {
      yield new Uint8Array(chunkOf(0).subarray(0, 4));
      throw new Error('aborted');
    }
    await expect(put(uploadId, 0, { body: aborted() })).rejects.toThrow(
      'aborted'
    );
    expect(await sessionFiles(uploadId)).toEqual([]);
  });

  it('rejects a checksum mismatch', async () => {
    await expectCode(
      put(uploadId, 0, { sha256: sha(Buffer.from('other-data')) }),
      'CHUNK_CHECKSUM_MISMATCH'
    );
    expect(await sessionFiles(uploadId)).toEqual([]);
  });

  it('limits concurrent chunk writes per session', async () => {
    service = createService({ maxConcurrentChunkWrites: 1 });
    let release: () => void = () => undefined;
    let reading: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const bodyStarted = new Promise<void>((resolve) => (reading = resolve));
    async function* slow() {
      reading();
      await gate;
      yield new Uint8Array(chunkOf(0));
    }
    const first = put(uploadId, 0, { body: slow() });
    // Wait until the first chunk is actually being received.
    await bodyStarted;
    await expectCode(put(uploadId, 1), 'TOO_MANY_REQUESTS');
    release();
    await expect(first).resolves.toMatchObject({ stored: true });
  });
});

describe('duplicates and resume', () => {
  it('treats a repeated chunk with the same checksum as an idempotent success', async () => {
    const { uploadId } = await createSession();
    await expect(put(uploadId, 0)).resolves.toMatchObject({ stored: true });
    let bodyRead = false;
    async function* tracked() {
      bodyRead = true;
      yield new Uint8Array(chunkOf(0));
    }
    await expect(put(uploadId, 0, { body: tracked() })).resolves.toMatchObject({
      stored: false,
    });
    expect(bodyRead).toBe(false);
  });

  it('rejects a different chunk for an already stored index', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 0);
    const other = Buffer.from('0123456789');
    await expectCode(
      put(uploadId, 0, { sha256: sha(other), body: bodyOf(other) }),
      'CHUNK_CONFLICT'
    );
  });

  it('stores concurrent duplicate requests exactly once', async () => {
    const { uploadId } = await createSession();
    const results = await Promise.all([put(uploadId, 1), put(uploadId, 1)]);
    expect(results.map((r) => r.stored).sort()).toEqual([false, true]);
    expect(await sessionFiles(uploadId)).toEqual(['000001.chunk']);
  });

  it('reports received and missing chunks for resuming', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 2);
    await put(uploadId, 0);
    await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
      receivedChunks: [0, 2],
      missingChunks: [1],
    });
  });
});

describe('complete', () => {
  it('refuses to complete while chunks are missing', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 0);
    const promise = service.complete(uploadId, OWNER);
    await expectCode(promise, 'CHUNKS_MISSING');
    await expect(promise).rejects.toMatchObject({
      details: { missingChunks: [1, 2] },
    });
  });

  it('assembles chunks in index order and hands the archive to the import', async () => {
    const { uploadId } = await createSession();
    await uploadAll(uploadId, [2, 0, 1]);
    const started = await service.complete(uploadId, OWNER);
    expect(started.status).toBe(UploadSessionStatus.ASSEMBLING);
    await service.whenIdle();

    expect(imported).toHaveLength(1);
    expect(imported[0].bytes).toEqual(FILE);
    expect(imported[0].request).toMatchObject({
      uploadId,
      patientId: PATIENT,
      extension: '.tar.gz',
      size: FILE.length,
      sha256: sha(FILE),
    });
    await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
      status: UploadSessionStatus.COMPLETED,
      result: RESULT,
    });
    // No temporary data is left once the import succeeded.
    expect(await readdir(path.join(root, uploadId))).toEqual(['session.json']);
  });

  it('is idempotent and never imports twice (concurrent and repeated calls)', async () => {
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await Promise.all([
      service.complete(uploadId, OWNER),
      service.complete(uploadId, OWNER),
      service.complete(uploadId, OWNER),
    ]);
    await service.whenIdle();
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    expect(imported).toHaveLength(1);
  });

  it('rejects chunks once the upload is being completed', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 0);
    await put(uploadId, 1);
    const last = chunkOf(2);
    await put(uploadId, 2);
    await service.complete(uploadId, OWNER);
    await expectCode(
      put(uploadId, 2, {
        sha256: sha(Buffer.from('xxxxx')),
        body: bodyOf(Buffer.from('xxxxx')),
        contentLength: String(last.length),
      }),
      'SESSION_NOT_UPLOADING'
    );
  });

  it('asks for damaged chunks again instead of failing the upload', async () => {
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await writeFile(
      path.join(root, uploadId, 'chunks', '000001.chunk'),
      'XXXXXXXXXX'
    );
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
      status: UploadSessionStatus.UPLOADING,
      missingChunks: [1],
      error: { code: 'CHUNKS_MISSING' },
    });
    expect(imported).toHaveLength(0);

    await put(uploadId, 1);
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    expect(imported[0].bytes).toEqual(FILE);
  });

  it('fails permanently and deletes the data when archive validation fails', async () => {
    importImpl = async () => {
      throw new ArchiveError('NO_USABLE_DICOM', 'No usable DICOM images.');
    };
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
      status: UploadSessionStatus.FAILED,
      retryable: false,
      error: { code: 'NO_USABLE_DICOM', message: 'No usable DICOM images.' },
    });
    expect(await readdir(path.join(root, uploadId))).toEqual(['session.json']);
  });

  it.each([
    ['an unexpected server error', new Error('database unavailable')],
    [
      'a server-side extraction failure',
      new ArchiveError('EXTRACTION_FAILED', 'disk problem'),
    ],
  ])(
    'keeps the assembled archive and allows a retry after %s',
    async (_l, error) => {
      importImpl = async () => {
        throw error;
      };
      const { uploadId } = await createSession();
      await uploadAll(uploadId);
      await service.complete(uploadId, OWNER);
      await service.whenIdle();
      const failed = await service.get(uploadId, OWNER);
      expect(failed).toMatchObject({
        status: UploadSessionStatus.FAILED,
        retryable: true,
        error: { code: 'PROCESSING_FAILED' },
      });
      expect(failed.error?.message).not.toContain('database');

      importImpl = async (request) => {
        imported.push({ request, bytes: await readFile(request.archivePath) });
        return RESULT;
      };
      await service.complete(uploadId, OWNER);
      await service.whenIdle();
      expect(imported[0].bytes).toEqual(FILE);
      await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
        status: UploadSessionStatus.COMPLETED,
      });
    }
  );

  it('fails permanently when the patient was deleted during the upload', async () => {
    patientExists = false;
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
      status: UploadSessionStatus.FAILED,
      retryable: false,
      error: { code: 'PATIENT_NOT_FOUND' },
    });
    expect(imported).toHaveLength(0);
  });
});

describe('cancel', () => {
  it('deletes the session and all its data', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 0);
    await service.cancel(uploadId, OWNER);
    await expect(stat(path.join(root, uploadId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expectCode(service.get(uploadId, OWNER), 'SESSION_NOT_FOUND');
  });

  it('refuses to cancel while the archive is being processed', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    importImpl = async () => {
      await gate;
      return RESULT;
    };
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);
    await expectCode(service.cancel(uploadId, OWNER), 'SESSION_BUSY');
    release();
  });
});

describe('listForOwner and clientFingerprint', () => {
  const FINGERPRINT = 'fp_0123456789abcdef';

  it('stores the opaque fingerprint and returns it with the extension', async () => {
    const session = await service.create({
      patientId: PATIENT,
      ownerSub: OWNER,
      fileName: 'study.tar.gz',
      fileSize: 25,
      clientFingerprint: FINGERPRINT,
    });
    expect(session).toMatchObject({
      clientFingerprint: FINGERPRINT,
      extension: '.tar.gz',
      fileSize: 25,
    });
  });

  it.each([
    'short',
    'has spaces in it!!',
    'x'.repeat(129),
    '../../etc/passwd00',
  ])('rejects a malformed fingerprint %p', async (clientFingerprint) => {
    await expectCode(
      service.create({
        patientId: PATIENT,
        ownerSub: OWNER,
        fileName: 'a.zip',
        fileSize: 25,
        clientFingerprint,
      }),
      'INVALID_REQUEST'
    );
  });

  it("lists only the owner's unfinished sessions", async () => {
    const pending = await createSession();
    await put(pending.uploadId, 0);
    const done = await createSession();
    await uploadAll(done.uploadId);
    await service.complete(done.uploadId, OWNER);
    await service.whenIdle();
    await service.create({
      patientId: PATIENT,
      ownerSub: 'user-b',
      fileName: 'a.zip',
      fileSize: 25,
    });

    const listed = await service.listForOwner(OWNER);
    expect(listed.map((s) => s.uploadId)).toEqual([pending.uploadId]);
    expect(listed[0]).toMatchObject({
      receivedChunks: [0],
      missingChunks: [1, 2],
    });
  });

  it('includes retryable failures but not permanent failures or expired sessions', async () => {
    importImpl = async () => {
      throw new Error('database unavailable');
    };
    const retryable = await createSession();
    await uploadAll(retryable.uploadId);
    await service.complete(retryable.uploadId, OWNER);
    await service.whenIdle();
    importImpl = async () => {
      throw new ArchiveError('NO_USABLE_DICOM', 'No usable DICOM images.');
    };
    const permanent = await createSession();
    await uploadAll(permanent.uploadId);
    await service.complete(permanent.uploadId, OWNER);
    await service.whenIdle();

    expect((await service.listForOwner(OWNER)).map((s) => s.uploadId)).toEqual([
      retryable.uploadId,
    ]);
    now += 60_001;
    expect(await service.listForOwner(OWNER)).toEqual([]);
  });
});

describe('sessions of deleted patients', () => {
  const GONE = '44444444-4444-4444-8444-444444444444';
  const sessionFor = (patientId: string) =>
    service.create({
      patientId,
      ownerSub: OWNER,
      fileName: 'study.zip',
      fileSize: 25,
      clientFingerprint: 'fp_0123456789abcdef',
    });

  it('are not listed for resuming', async () => {
    const orphan = await sessionFor(GONE);
    const alive = await createSession();
    deletedPatients.add(GONE);
    const listed = (await service.listForOwner(OWNER)).map((s) => s.uploadId);
    expect(listed).toEqual([alive.uploadId]);
    expect(listed).not.toContain(orphan.uploadId);
  });

  it('are removed by the cleanup job', async () => {
    const orphan = await sessionFor(GONE);
    const alive = await createSession();
    deletedPatients.add(GONE);
    await service.cleanup();
    expect(await legacySessionIds()).toEqual([alive.uploadId]);
    expect(orphan.uploadId).toBeDefined();
  });

  it('are kept when the patient check fails (e.g. database unavailable)', async () => {
    const session = await sessionFor(GONE);
    patientCheckError = new Error('database unavailable');
    await service.cleanup();
    expect(await legacySessionIds()).toEqual([session.uploadId]);
  });

  it('are not removed while being imported', async () => {
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    importImpl = async () => {
      entered();
      await gate;
      return RESULT;
    };
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);
    await started;
    deletedPatients.add(PATIENT);
    await service.cleanup();
    expect(await legacySessionIds()).toEqual([uploadId]);
    release();
  });
});

describe('cancelForPatient', () => {
  const OTHER_PATIENT = '33333333-3333-4333-8333-333333333333';

  it("removes the patient's unfinished sessions only and frees the quota", async () => {
    const first = await createSession();
    await put(first.uploadId, 0);
    const second = await createSession();
    const other = await service.create({
      patientId: OTHER_PATIENT,
      ownerSub: OWNER,
      fileName: 'a.zip',
      fileSize: 25,
    });
    // Per-user quota (3) is exhausted.
    await expectCode(createSession(), 'TOO_MANY_SESSIONS');

    await expect(service.cancelForPatient(PATIENT)).resolves.toBe(2);

    expect(await legacySessionIds()).toEqual([other.uploadId]);
    await expectCode(service.get(first.uploadId, OWNER), 'SESSION_NOT_FOUND');
    await expectCode(service.get(second.uploadId, OWNER), 'SESSION_NOT_FOUND');
    await expect(createSession()).resolves.toBeDefined();
  });

  it('also removes a retryable failed session (assembled data included)', async () => {
    importImpl = async () => {
      throw new Error('database unavailable');
    };
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    await expect(service.cancelForPatient(PATIENT)).resolves.toBe(1);
    expect(await legacySessionIds()).toEqual([]);
  });

  it('leaves a session that is being imported alone', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    importImpl = async () => {
      await gate;
      return RESULT;
    };
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);

    await expect(service.cancelForPatient(PATIENT)).resolves.toBe(0);
    expect(await legacySessionIds()).toEqual([uploadId]);
    release();
  });
});

describe('cleanup', () => {
  it('deletes expired unfinished sessions', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 0);
    now += 60_001;
    await expectCode(service.get(uploadId, OWNER), 'SESSION_NOT_FOUND');
    await service.cleanup();
    expect(await legacySessionIds()).toEqual([]);
  });

  it('keeps finished session status only for the retention period', async () => {
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    await service.complete(uploadId, OWNER);
    await service.whenIdle();
    now += 9_000;
    await service.cleanup();
    await expect(service.get(uploadId, OWNER)).resolves.toMatchObject({
      status: UploadSessionStatus.COMPLETED,
    });
    now += 2_000;
    await service.cleanup();
    expect(await legacySessionIds()).toEqual([]);
  });

  it('removes stale partial chunk files but keeps stored chunks', async () => {
    const { uploadId } = await createSession();
    await put(uploadId, 0);
    const stale = path.join(root, uploadId, 'chunks', '.incoming-1-abcdef');
    await writeFile(stale, 'partial');
    const old = new Date(now - 10_000);
    await utimes(stale, old, old);
    await service.cleanup();
    expect(await sessionFiles(uploadId)).toEqual(['000000.chunk']);
  });

  it('recovers sessions interrupted by a restart', async () => {
    const { uploadId } = await createSession();
    await uploadAll(uploadId);
    // Simulate a crash during assembly: status persisted, no job running.
    const recordPath = path.join(root, uploadId, 'session.json');
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    await writeFile(
      recordPath,
      JSON.stringify({ ...record, status: 'assembling' })
    );
    await mkdir(path.join(root, uploadId, 'assemble.lock'));

    const restarted = createService();
    await restarted.init();
    await expect(restarted.get(uploadId, OWNER)).resolves.toMatchObject({
      status: UploadSessionStatus.UPLOADING,
      missingChunks: [],
    });
    await restarted.complete(uploadId, OWNER);
    await restarted.whenIdle();
    expect(imported[0].bytes).toEqual(FILE);
  });

  it('refuses a session directory inside a publicly served directory', async () => {
    const unsafe = new UploadSessionService(
      config({ rootDir: path.join(root, 'public', 'sessions') }),
      {
        importArchive: importImpl,
        patientExists: async () => true,
        publicRoots: [path.join(root, 'public')],
      }
    );
    await expect(unsafe.init()).rejects.toThrow(/publicly served/);
  });

  it.each(['gui', 'oauth', 'assets'])(
    'rejects a session store inside the %s static root',
    async (name) => {
      const publicRoot = path.join(root, name);
      const unsafe = createService({
        rootDir: path.join(publicRoot, 'sessions'),
      });
      await expect(unsafe.init([publicRoot])).rejects.toThrow(
        /publicly served/
      );
    }
  );

  it('rejects a session store containing a static root after path normalization', async () => {
    const unsafe = createService({ rootDir: path.join(root, 'private', '..') });
    await expect(unsafe.init([path.join(root, 'gui')])).rejects.toThrow(
      /publicly served/
    );
  });

  it('rejects overlapping directories whose names begin with two dots', async () => {
    const publicRoot = path.join(root, 'gui');
    await expect(
      createService({ rootDir: path.join(publicRoot, '..private') }).init([
        publicRoot,
      ])
    ).rejects.toThrow(/publicly served/);
    await expect(
      createService({ rootDir: path.join(root, 'sessions') }).init([
        path.join(root, 'sessions', '..gui'),
      ])
    ).rejects.toThrow(/publicly served/);
  });

  it.each(['project-v2', 'project-v3'])(
    'rejects a symlinked %s namespace and existing session directory',
    async (namespace) => {
      const gui = path.join(root, 'gui');
      const privateRoot = path.join(root, 'private');
      await mkdir(gui);
      await mkdir(privateRoot);
      await linkDirectory(gui, path.join(privateRoot, namespace));
      await expect(
        createService({ rootDir: privateRoot }).init([gui])
      ).rejects.toThrow(/symbolic link|publicly served/);

      const otherRoot = path.join(root, 'other-private');
      await mkdir(otherRoot);
      await linkDirectory(gui, path.join(otherRoot, PATIENT));
      await expect(
        createService({ rootDir: otherRoot }).init([gui])
      ).rejects.toThrow(/symbolic link|publicly served/);

      const scopedRoot = path.join(root, 'scoped-private');
      await mkdir(path.join(scopedRoot, namespace), { recursive: true });
      await linkDirectory(gui, path.join(scopedRoot, namespace, PATIENT));
      await expect(
        createService({ rootDir: scopedRoot }).init([gui])
      ).rejects.toThrow(/symbolic link|publicly served/);
    }
  );

  it('rejects a symlink used as the legacy namespace root', async () => {
    const privateRoot = path.join(root, 'private');
    await mkdir(privateRoot);
    await linkDirectory(privateRoot, path.join(root, 'legacy-link'));
    await expect(
      createService({ rootDir: path.join(root, 'legacy-link') }).init()
    ).rejects.toThrow(/symbolic link/);
  });

  it.each(['project-v2', 'project-v3'])(
    'rejects a symlink inside an existing %s session directory',
    async (namespace) => {
      const privateRoot = path.join(root, 'private');
      const publicRoot = path.join(root, 'gui');
      await mkdir(path.join(privateRoot, namespace, PATIENT), {
        recursive: true,
      });
      await mkdir(publicRoot);
      await linkDirectory(
        publicRoot,
        path.join(privateRoot, namespace, PATIENT, 'chunks')
      );
      await expect(
        createService({ rootDir: privateRoot }).init([publicRoot])
      ).rejects.toThrow(/symbolic link/);
    }
  );

  it.each(['gui', 'oauth', 'assets'])(
    'rejects a preexisting nested %s symlink to the storage parent',
    async (name) => {
      const privateRoot = path.join(root, 'private');
      const publicRoot = path.join(root, name);
      await mkdir(privateRoot);
      await mkdir(path.join(publicRoot, 'nested'), { recursive: true });
      await linkDirectory(root, path.join(publicRoot, 'nested', 'parent'));
      await expect(
        createService({ rootDir: privateRoot }).init([publicRoot])
      ).rejects.toThrow(/publicly served/);
    }
  );

  // Junction creation uses Win32 path semantics; symlink cases run elsewhere.
  (process.platform === 'win32' ? it : it.skip)(
    'rejects a Windows junction used as a project namespace',
    async () => {
      const gui = path.join(root, 'gui');
      const privateRoot = path.join(root, 'private');
      await mkdir(gui);
      await mkdir(privateRoot);
      await symlink(gui, path.join(privateRoot, 'project-v2'), 'junction');
      await expect(
        createService({ rootDir: privateRoot }).init([gui])
      ).rejects.toThrow(/symbolic link|publicly served/);
    }
  );

  it('resolves symlinks on either side of the static boundary', async () => {
    const gui = path.join(root, 'gui');
    await mkdir(gui);
    await linkDirectory(gui, path.join(root, 'gui-link'));
    const storeThroughLink = createService({
      rootDir: path.join(root, 'gui-link', 'sessions'),
    });
    await expect(storeThroughLink.init([gui])).rejects.toThrow(
      /publicly served/
    );

    const privateRoot = path.join(root, 'private');
    await mkdir(privateRoot);
    await linkDirectory(privateRoot, path.join(root, 'public-link'));
    const storeContainingLink = createService({ rootDir: privateRoot });
    await expect(
      storeContainingLink.init([path.join(root, 'public-link', 'gui')])
    ).rejects.toThrow(/publicly served/);
  });

  it('fails closed on a dangling symlink in a static root', async () => {
    const target = path.join(root, 'missing');
    await mkdir(target);
    await linkDirectory(target, path.join(root, 'dangling'));
    await rm(target, { recursive: true });
    await expect(
      createService().init([path.join(root, 'dangling', 'gui')])
    ).rejects.toThrow(/Unresolvable symbolic link/);
  });

  it('blocks the previously public HTTP route to a v2 session record', async () => {
    const gui = path.join(root, 'gui');
    const sessionRoot = path.join(gui, 'sessions');
    const unguarded = createService({ rootDir: sessionRoot });
    await unguarded.init();
    const session = await unguarded.createProject({
      transaction: {} as Transaction,
      ownerSub: OWNER,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic' },
      },
    });
    const app = express();
    app.use(express.static(gui));
    const server = app.listen(0);
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No HTTP port');
      const response = await fetch(
        `http://127.0.0.1:${address.port}/sessions/project-v3/${session.uploadId}/session.json`
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(session.uploadId);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
    await expect(
      createService({ rootDir: sessionRoot }).init([gui])
    ).rejects.toThrow(/publicly served/);
  });
});

describe('project-scoped upload intent (#101.2)', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const createProject = (projectId = A, kind: 'NEW' | 'EXISTING' = 'NEW') =>
    service.createProject({
      transaction: {} as Transaction,
      ownerSub: OWNER,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      clientFingerprint: 'same-file-hint-123456',
      intent: {
        projectId,
        ownerName: 'Synthetic admin',
        target:
          kind === 'NEW'
            ? { kind, name: 'Synthetic draft', notes: 'Private draft' }
            : { kind, patientId: PATIENT },
      },
    });

  it('rejects a missing or modified authoritative v3 binding', async () => {
    const session = await createProject();
    const recordPath = path.join(
      root,
      'project-v3',
      session.uploadId,
      'session.json'
    );
    const original = JSON.parse(await readFile(recordPath, 'utf8'));
    await writeFile(
      recordPath,
      JSON.stringify({ ...original, ownerSub: 'other' })
    );
    await expectCode(
      service.get(session.uploadId, 'other', A),
      'SESSION_NOT_FOUND'
    );
    await writeFile(recordPath, JSON.stringify(original));
    intents.delete(session.uploadId);
    await expectCode(
      service.get(session.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      put(session.uploadId, 0, { projectId: A }),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      service.cancel(session.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    expect(imported).toEqual([]);
  });

  it('stops accepting chunks once the authoritative hash is bound', async () => {
    const session = await createProject();
    const intent = intents.get(session.uploadId);
    if (!intent) throw new Error('Missing synthetic intent');
    intents.set(session.uploadId, {
      ...intent,
      state: 'HASH_BOUND',
      archiveSha256: sha(FILE),
      hashBoundAt: new Date(now),
    });
    await expectCode(
      put(session.uploadId, 0, { projectId: A }),
      'SESSION_NOT_UPLOADING'
    );
  });

  it('does not reserve transport quota after a durable commit', async () => {
    service = createService({ maxActiveSessionsPerUser: 1 });
    await service.init();
    const session = await createProject();
    const intent = intents.get(session.uploadId);
    if (!intent) throw new Error('Missing synthetic intent');
    intents.set(session.uploadId, { ...intent, state: 'COMMITTED' });
    expect(await service.listForOwner(OWNER, A)).toEqual([]);
    await expect(createProject()).resolves.toBeDefined();
  });

  it('keeps historical v2 readable and cancellable without adoption or chunks', async () => {
    const source = await createProject();
    const id = '22222222-2222-4222-8222-222222222222';
    const record = JSON.parse(
      await readFile(
        path.join(root, 'project-v3', source.uploadId, 'session.json'),
        'utf8'
      )
    );
    await mkdir(path.join(root, 'project-v2', id, 'chunks'), {
      recursive: true,
    });
    await writeFile(
      path.join(root, 'project-v2', id, 'session.json'),
      JSON.stringify({
        ...record,
        uploadId: id,
        version: 2,
      })
    );
    expect(await service.get(id, OWNER, A)).toMatchObject({ uploadId: id });
    await expectCode(put(id, 0, { projectId: A }), 'SESSION_NOT_UPLOADING');
    await expectCode(
      service.completeProject(id, OWNER, A),
      'PROJECT_IMPORT_NOT_READY'
    );
    await writeFile(
      path.join(root, 'project-v2', id, 'session.json'),
      JSON.stringify({
        ...record,
        uploadId: id,
        version: 2,
        status: UploadSessionStatus.COMPLETED,
      })
    );
    await expectCode(
      service.completeProject(id, OWNER, A),
      'PROJECT_IMPORT_NOT_READY'
    );
    expect(intents.has(id)).toBe(false);
    await service.cancel(id, OWNER, A);
    await expectCode(service.get(id, OWNER, A), 'SESSION_NOT_FOUND');
  });

  it('removes a filesystem session orphaned by a failed create transaction', async () => {
    const session = await createProject();
    intents.delete(session.uploadId);
    service = createService();
    await service.init();
    await expectCode(
      service.get(session.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    expect(
      await readdir(path.join(root, 'project-v3', session.uploadId)).catch(
        () => []
      )
    ).toEqual([]);
  });

  it('expires old database-only intents after restart and clears private input', async () => {
    const pending = await createProject();
    const bound = await createProject();
    const recent = await createProject();
    await rm(path.join(root, 'project-v3', pending.uploadId), {
      recursive: true,
    });
    await rm(path.join(root, 'project-v3', bound.uploadId), {
      recursive: true,
    });
    await rm(path.join(root, 'project-v3', recent.uploadId), {
      recursive: true,
    });
    const boundIntent = intents.get(bound.uploadId);
    if (!boundIntent) throw new Error('Missing synthetic intent');
    intents.set(bound.uploadId, { ...boundIntent, state: 'HASH_BOUND' });
    const recentIntent = intents.get(recent.uploadId);
    if (!recentIntent) throw new Error('Missing synthetic intent');
    intents.set(recent.uploadId, {
      ...recentIntent,
      expiresAt: new Date(now + config().sessionTtlMs * 1.5),
    });
    now += config().sessionTtlMs + 1;
    service = createService();
    await service.init();
    for (const id of [pending.uploadId, bound.uploadId]) {
      expect(intents.get(id)).toMatchObject({
        state: 'EXPIRED',
        newPatientName: null,
        newPatientSlug: null,
        newPatientNotes: null,
      });
    }
    expect(intents.get(recent.uploadId)?.state).toBe('PENDING');
  });

  it('retains old committed receipts and old intents with a live v3 directory', async () => {
    const live = await createProject();
    const committed = await createProject();
    await rm(path.join(root, 'project-v3', committed.uploadId), {
      recursive: true,
    });
    const committedIntent = intents.get(committed.uploadId);
    if (!committedIntent) throw new Error('Missing synthetic intent');
    intents.set(committed.uploadId, {
      ...committedIntent,
      state: 'COMMITTED',
      createdAt: new Date(now - config().sessionTtlMs - 1),
    });
    const liveIntent = intents.get(live.uploadId);
    if (!liveIntent) throw new Error('Missing synthetic intent');
    intents.set(live.uploadId, {
      ...liveIntent,
      createdAt: new Date(now - config().sessionTtlMs - 1),
    });
    await service.cleanup();
    expect(intents.get(committed.uploadId)?.state).toBe('COMMITTED');
    expect(intents.get(live.uploadId)?.state).toBe('PENDING');
  });

  it('closes the durable intent before a v3 cancellation removes its files', async () => {
    const session = await createProject();
    await service.cancel(session.uploadId, OWNER, A);
    expect(intents.get(session.uploadId)?.state).toBe('CANCELLED');
    expect(
      await readdir(path.join(root, 'project-v3', session.uploadId)).catch(
        () => []
      )
    ).toEqual([]);
  });

  it('expires a v3 intent at its TTL and leaves a repeated cleanup unchanged', async () => {
    const session = await createProject();
    await rm(path.join(root, 'project-v3', session.uploadId), {
      recursive: true,
    });
    now += config().sessionTtlMs - 1;
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
    now += 1;
    await service.cleanup();
    const closedAt = intents.get(session.uploadId)?.closedAt;
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
    now += 1;
    await service.cleanup();
    expect(intents.get(session.uploadId)?.closedAt).toEqual(closedAt);
  });

  it('closes the durable intent before TTL cleanup removes a live v3 directory', async () => {
    const session = await createProject();
    now += config().sessionTtlMs + 1;
    const scan = jest
      .spyOn(fakeIntents, 'listOpenBefore')
      .mockResolvedValue([]);
    try {
      await service.cleanup();
    } finally {
      scan.mockRestore();
    }
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
    expect(
      await readdir(path.join(root, 'project-v3', session.uploadId)).catch(
        () => []
      )
    ).toEqual([]);
  });

  it('keeps concurrent orphan cleanup idempotent', async () => {
    const session = await createProject();
    await rm(path.join(root, 'project-v3', session.uploadId), {
      recursive: true,
    });
    now += config().sessionTtlMs + 1;
    await Promise.all([service.cleanup(), service.cleanup()]);
    expect(intents.get(session.uploadId)).toMatchObject({
      state: 'EXPIRED',
      newPatientName: null,
      newPatientNotes: null,
    });
  });

  it('expires old intents whose v3 directory was renamed', async () => {
    const session = await createProject();
    const renamed = randomUUID();
    await rename(
      path.join(root, 'project-v3', session.uploadId),
      path.join(root, 'project-v3', renamed)
    );
    now += config().sessionTtlMs + 1;
    service = createService();
    await service.init();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
  });

  it('expires a due v3 intent with missing metadata and retains unknown files', async () => {
    const session = await createProject();
    const dir = path.join(root, 'project-v3', session.uploadId);
    await rm(path.join(dir, 'session.json'));
    await utimes(
      dir,
      new Date(now - config().sessionTtlMs - 1),
      new Date(now - config().sessionTtlMs - 1)
    );
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
    expect(await readdir(dir)).toContain('chunks');
  });

  it('keeps uncertain creation files while the authoritative DB row exists or cannot be read', async () => {
    const session = await service.createProject({
      transaction: { afterCommit: jest.fn() } as unknown as Transaction,
      ownerSub: OWNER,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId: A,
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
    const dir = path.join(root, 'project-v3', session.uploadId);
    intentGetError = new Error('Synthetic database outage');
    await service.reconcileProjectCreate(session.uploadId);
    expect(await readdir(dir)).toContain('session.json');
    intentGetError = undefined;
    await service.reconcileProjectCreate(session.uploadId);
    expect(await readdir(dir)).toContain('session.json');
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
  });

  it('expires database-only intents in bounded batches', async () => {
    const session = await createProject();
    const seed = intents.get(session.uploadId);
    if (!seed) throw new Error('Missing synthetic intent');
    await rm(path.join(root, 'project-v3', session.uploadId), {
      recursive: true,
    });
    for (let index = 0; index < 100; index += 1) {
      const uploadId = randomUUID();
      intents.set(uploadId, { ...seed, uploadId });
    }
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(
      [...intents.values()].filter((intent) => intent.state === 'EXPIRED')
    ).toHaveLength(100);
    await service.cleanup();
    expect(
      [...intents.values()].filter((intent) => intent.state === 'EXPIRED')
    ).toHaveLength(101);
  });

  it('fails closed when the orphan-intent scan cannot read the database', async () => {
    const session = await createProject();
    await rm(path.join(root, 'project-v3', session.uploadId), {
      recursive: true,
    });
    now += config().sessionTtlMs + 1;
    intentScanError = new Error('Synthetic database outage');
    await expect(service.cleanup()).rejects.toThrow(
      'Synthetic database outage'
    );
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
  });

  it('reconciles a rolled-back create only after the transaction settles', async () => {
    const session = await service.createProject({
      transaction: { afterCommit: jest.fn() } as unknown as Transaction,
      ownerSub: OWNER,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId: A,
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
    intents.delete(session.uploadId); // simulated transaction rollback
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(
      await readdir(path.join(root, 'project-v3', session.uploadId))
    ).toContain('session.json');
    await service.reconcileProjectCreate(session.uploadId);
    expect(
      await readdir(path.join(root, 'project-v3', session.uploadId)).catch(
        () => []
      )
    ).toEqual([]);
  });

  it('expires the v3 intent when its EXISTING patient has been deleted', async () => {
    const session = await createProject(A, 'EXISTING');
    deletedPatients.add(PATIENT);
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
    await expectCode(
      service.get(session.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
  });

  it('expires a due malformed v3 transport cache and retains unknown files', async () => {
    const session = await createProject();
    const dir = path.join(root, 'project-v3', session.uploadId);
    await writeFile(path.join(dir, 'session.json'), '{broken');
    await utimes(
      dir,
      new Date(now - config().sessionTtlMs - 1),
      new Date(now - config().sessionTtlMs - 1)
    );
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
    expect(await readdir(dir)).toContain('session.json');
  });

  it('expires both namespaces on restart and releases shared reservations', async () => {
    const legacy = await createSession();
    const scoped = await createProject();
    for (const [file, status] of [
      [path.join(root, legacy.uploadId, 'session.json'), 'assembling'],
      [
        path.join(root, 'project-v3', scoped.uploadId, 'session.json'),
        'processing',
      ],
    ]) {
      const record = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...record, status }));
    }
    now += config().sessionTtlMs + 1;
    service = createService();
    await service.init();
    await expectCode(service.get(legacy.uploadId, OWNER), 'SESSION_NOT_FOUND');
    await expectCode(
      service.get(scoped.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    expect(
      await readdir(path.join(root, legacy.uploadId)).catch(() => [])
    ).toEqual([]);
    expect(
      await readdir(path.join(root, 'project-v3', scoped.uploadId)).catch(
        () => []
      )
    ).toEqual([]);
    await createSession();
    await createProject();
    await createProject(B);
    expect(imported).toEqual([]);
  });

  it('recovers interrupted v1 assembly and v3 processing without ingestion', async () => {
    const legacy = await createSession();
    const scoped = await createProject();
    const legacyPath = path.join(root, legacy.uploadId);
    const projectPath = path.join(root, 'project-v3', scoped.uploadId);
    for (const [directory, status] of [
      [legacyPath, 'assembling'],
      [projectPath, 'processing'],
    ]) {
      const recordPath = path.join(directory, 'session.json');
      const record = JSON.parse(await readFile(recordPath, 'utf8'));
      await writeFile(
        recordPath,
        JSON.stringify({
          ...record,
          status,
          ...(status === 'processing' ? { sha256: sha(FILE) } : {}),
        })
      );
      await mkdir(path.join(directory, 'assemble.lock'));
    }
    await writeFile(path.join(projectPath, 'assembled.bin'), FILE);
    service = createService();
    await service.init();
    expect(await service.get(legacy.uploadId, OWNER)).toMatchObject({
      status: UploadSessionStatus.UPLOADING,
    });
    expect(await service.get(scoped.uploadId, OWNER, A)).toMatchObject({
      status: UploadSessionStatus.FAILED,
      retryable: true,
    });
    await expectCode(
      service.completeProject(scoped.uploadId, OWNER, A),
      'PROJECT_IMPORT_NOT_READY'
    );
    expect(imported).toEqual([]);
  });

  it('persists a private v3 intent, reserves an ID, and survives restart without a patient row', async () => {
    patientExists = false;
    const session = await createProject();
    expect(session).toMatchObject({ projectId: A, targetKind: 'NEW' });
    expect(session.patientId).not.toBe(PATIENT);
    expect(JSON.stringify(session)).not.toContain('Private draft');
    const recordPath = path.join(
      root,
      'project-v3',
      session.uploadId,
      'session.json'
    );
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    expect(record).toMatchObject({
      version: 3,
      ownerSub: OWNER,
      patientId: session.patientId,
      projectIntent: {
        projectId: A,
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
    if (process.platform !== 'win32')
      expect((await stat(recordPath)).mode & 0o777).toBe(0o600);

    await put(session.uploadId, 0, { projectId: A });
    service = createService();
    await service.init();
    expect(await service.get(session.uploadId, OWNER, A)).toMatchObject({
      patientId: session.patientId,
      projectId: A,
      receivedChunks: [0],
    });
    expect(await service.listForOwner(OWNER, A)).toHaveLength(1);
    expect(imported).toEqual([]);
  });

  it('separates project/list/owner and legacy paths even for the same file hint', async () => {
    const first = await createProject(A, 'EXISTING');
    const second = await createProject(B, 'EXISTING');
    const legacy = await createSession();
    expect(
      (await service.listForOwner(OWNER, A)).map((s) => s.uploadId)
    ).toEqual([first.uploadId]);
    expect(
      (await service.listForOwner(OWNER, B)).map((s) => s.uploadId)
    ).toEqual([second.uploadId]);
    expect((await service.listForOwner(OWNER)).map((s) => s.uploadId)).toEqual([
      legacy.uploadId,
    ]);
    expect(await service.listForOwner('other-owner', A)).toEqual([]);
    await expectCode(service.get(first.uploadId, OWNER), 'SESSION_NOT_FOUND');
    await expectCode(
      service.get(first.uploadId, OWNER, B),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      service.get(first.uploadId, 'other-owner', A),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      service.get(legacy.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      put(first.uploadId, 0, { projectId: B }),
      'SESSION_NOT_FOUND'
    );
    await expectCode(put(first.uploadId, 0), 'SESSION_NOT_FOUND');
    await expectCode(
      put(legacy.uploadId, 0, { projectId: A }),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      service.cancel(first.uploadId, OWNER, B),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      service.cancel(first.uploadId, OWNER),
      'SESSION_NOT_FOUND'
    );
    expect(
      await readdir(
        path.join(root, 'project-v3', first.uploadId, 'chunks')
      ).catch(() => [])
    ).toEqual([]);
  });

  it('reuses chunk validation and idempotency, but can never publish via legacy or project complete', async () => {
    const session = await createProject();
    const id = session.uploadId;
    await expectCode(
      put(id, 0, { projectId: A, sha256: '0'.repeat(64) }),
      'CHUNK_CHECKSUM_MISMATCH'
    );
    for (const index of [2, 0, 1]) await put(id, index, { projectId: A });
    expect((await put(id, 0, { projectId: A })).stored).toBe(false);
    await expectCode(
      service.completeProject(id, OWNER, B),
      'SESSION_NOT_FOUND'
    );
    await expectCode(
      service.completeProject(id, 'other-owner', A),
      'SESSION_NOT_FOUND'
    );
    await expectCode(service.complete(id, OWNER), 'SESSION_NOT_FOUND');
    await expectCode(
      service.completeProject(id, OWNER, A),
      'PROJECT_IMPORT_NOT_READY'
    );
    await expectCode(
      service.completeProject(id, OWNER, A),
      'PROJECT_IMPORT_NOT_READY'
    );
    await service.whenIdle();
    expect(imported).toEqual([]);
    expect(await service.get(id, OWNER, A)).toMatchObject({
      status: UploadSessionStatus.UPLOADING,
      missingChunks: [],
    });
    expect(
      await readdir(path.join(root, 'project-v3', id, 'chunks')).catch(() => [])
    ).toHaveLength(3);
    await service.cancel(id, OWNER, A);
    await expectCode(service.get(id, OWNER, A), 'SESSION_NOT_FOUND');
  });

  it('does not bypass global session limits by using another project', async () => {
    await createProject(A);
    await createProject(B);
    await createSession();
    await expectCode(createProject(A), 'TOO_MANY_SESSIONS');
  });

  it('shares the global byte reservation across both namespaces', async () => {
    service = createService({ maxActiveBytesTotal: FILE.length * 2 });
    await service.init();
    await service.createProject({
      transaction: {} as Transaction,
      ownerSub: OWNER,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId: A,
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
    await createSession();
    await expectCode(createProject(B), 'INSUFFICIENT_STORAGE');
  });

  it('never adopts a v1 or malformed v2 record into another mode on recovery', async () => {
    const session = await createProject();
    const filename = path.join(
      root,
      'project-v3',
      session.uploadId,
      'session.json'
    );
    const record = JSON.parse(await readFile(filename, 'utf8'));
    await writeFile(filename, JSON.stringify({ ...record, version: 1 }));
    await expectCode(
      service.get(session.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    await expectCode(service.get(session.uploadId, OWNER), 'SESSION_NOT_FOUND');
    // Both fields can be changed together; the directory still identifies v2.
    await writeFile(
      filename,
      JSON.stringify({ ...record, version: 1, projectIntent: undefined })
    );
    service = createService();
    await service.init();
    await service.cleanup();
    await expectCode(service.get(session.uploadId, OWNER), 'SESSION_NOT_FOUND');
    await expectCode(
      service.complete(session.uploadId, OWNER),
      'SESSION_NOT_FOUND'
    );
    expect(
      (await service.listForOwner(OWNER)).map((entry) => entry.uploadId)
    ).not.toContain(session.uploadId);
    expect(imported).toEqual([]);
    await writeFile(
      filename,
      JSON.stringify({ ...record, projectIntent: null })
    );
    await expectCode(
      service.get(session.uploadId, OWNER, A),
      'SESSION_NOT_FOUND'
    );
    await expectCode(service.get(session.uploadId, OWNER), 'SESSION_NOT_FOUND');
  });

  it('discards a streamed chunk if the project archives before commit', async () => {
    const session = await createProject();
    let releaseStream!: () => void;
    let markStreaming!: () => void;
    const streaming = new Promise<void>((resolve) => (markStreaming = resolve));
    const streamGate = new Promise<void>(
      (resolve) => (releaseStream = resolve)
    );
    const data = chunkOf(0);
    let active = true;
    async function* delayedBody() {
      markStreaming();
      await streamGate;
      yield new Uint8Array(data);
    }
    const pending = put(session.uploadId, 0, {
      projectId: A,
      body: delayedBody(),
      commitGuard: async (commit) => {
        if (!active) throw new Error('archived');
        return commit();
      },
    });
    await streaming;
    active = false;
    releaseStream();
    await expect(pending).rejects.toThrow('archived');
    expect(
      await readdir(path.join(root, 'project-v3', session.uploadId, 'chunks'))
    ).toEqual([]);
    expect(await service.get(session.uploadId, OWNER, A)).toMatchObject({
      receivedChunks: [],
    });
  });

  it('rejects a malformed intent before creating a session directory', async () => {
    await expectCode(
      service.createProject({
        transaction: {} as Transaction,
        ownerSub: OWNER,
        fileName: 'synthetic.zip',
        fileSize: FILE.length,
        intent: {
          projectId: A,
          ownerName: 'Synthetic',
          target: { kind: 'NEW', name: '  ' },
        },
      }),
      'INVALID_REQUEST'
    );
    expect(await legacySessionIds()).toEqual([]);
  });

  it('uses authorized chunk activity to slide authoritative v3 expiry', async () => {
    const session = await createProject();
    const originalExpiry = intents.get(session.uploadId)?.expiresAt.getTime();
    expect(originalExpiry).toBe(now + config().sessionTtlMs);
    now += 50_000;
    await put(session.uploadId, 0, { projectId: A });
    expect(intents.get(session.uploadId)?.expiresAt.getTime()).toBe(
      now + config().sessionTtlMs
    );
    now = (originalExpiry as number) + 1;
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
    expect(await service.get(session.uploadId, OWNER, A)).toMatchObject({
      receivedChunks: [0],
    });
    now += 50_000;
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
  });

  it('keeps an in-flight create while expiring an independent orphan', async () => {
    const inflight = await service.createProject({
      transaction: { afterCommit: jest.fn() } as unknown as Transaction,
      ownerSub: OWNER,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId: A,
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
    const orphan = await createProject();
    for (const id of [inflight.uploadId, orphan.uploadId])
      await rm(path.join(root, 'project-v3', id), { recursive: true });
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(intents.get(inflight.uploadId)?.state).toBe('PENDING');
    expect(intents.get(orphan.uploadId)?.state).toBe('EXPIRED');
  });

  it('resets the orphan cursor so an older eligible intent is revisited', async () => {
    const seedSession = await createProject();
    const seed = intents.get(seedSession.uploadId);
    if (!seed) throw new Error('Missing synthetic intent');
    await rm(path.join(root, 'project-v3', seedSession.uploadId), {
      recursive: true,
    });
    for (let index = 0; index < 100; index += 1) {
      const uploadId = randomUUID();
      intents.set(uploadId, { ...seed, uploadId });
    }
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    await service.cleanup();
    const older = randomUUID();
    intents.set(older, {
      ...seed,
      uploadId: older,
      expiresAt: new Date(seed.expiresAt.getTime() - 1000),
    });
    await service.cleanup();
    expect(intents.get(older)?.state).toBe('EXPIRED');
  });

  it('isolates a UUID-named regular file and symlink without deleting them', async () => {
    const regular = await createProject();
    const linked = await createProject();
    const orphan = await createProject();
    const regularPath = path.join(root, 'project-v3', regular.uploadId);
    const linkedPath = path.join(root, 'project-v3', linked.uploadId);
    await rm(regularPath, { recursive: true });
    await rm(linkedPath, { recursive: true });
    await rm(path.join(root, 'project-v3', orphan.uploadId), {
      recursive: true,
    });
    await writeFile(regularPath, 'unknown synthetic file');
    await linkDirectory(root, linkedPath);
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(intents.get(regular.uploadId)?.state).toBe('PENDING');
    expect(intents.get(linked.uploadId)?.state).toBe('PENDING');
    expect(intents.get(orphan.uploadId)?.state).toBe('EXPIRED');
    expect(await readFile(regularPath, 'utf8')).toBe('unknown synthetic file');
    expect((await lstat(linkedPath)).isSymbolicLink()).toBe(true);
  });

  it.each(['EACCES', 'EIO'])(
    'does not infer an orphan from %s on an entry',
    async (code) => {
      const blocked = await createProject();
      const orphan = await createProject();
      await rm(path.join(root, 'project-v3', blocked.uploadId), {
        recursive: true,
      });
      await rm(path.join(root, 'project-v3', orphan.uploadId), {
        recursive: true,
      });
      projectEntryErrors.set(blocked.uploadId, code);
      now += config().sessionTtlMs + 1;
      await service.cleanup();
      expect(intents.get(blocked.uploadId)?.state).toBe('PENDING');
      expect(intents.get(orphan.uploadId)?.state).toBe('EXPIRED');
    }
  );

  it('rejects a replaced root even when its marker is copied', async () => {
    const session = await createProject();
    await rm(path.join(root, 'project-v3', session.uploadId), {
      recursive: true,
    });
    const original = `${root}-original`;
    await rename(root, original);
    try {
      await mkdir(path.join(root, 'project-v3'), { recursive: true });
      await copyFile(
        path.join(original, '.project-import-storage.json'),
        path.join(root, '.project-import-storage.json')
      );
      now += config().sessionTtlMs + 1;
      await expect(service.cleanup()).rejects.toThrow(
        /identity does not match/
      );
      expect(intents.get(session.uploadId)?.state).toBe('PENDING');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rename(original, root);
    }
  });

  it('does not expire an intent when its storage namespace is unavailable', async () => {
    const session = await createProject();
    await rm(path.join(root, 'project-v3'), { recursive: true });
    now += config().sessionTtlMs + 1;
    await expect(service.cleanup()).rejects.toThrow(/namespace is unavailable/);
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
  });
});

describe('project import availability safety regressions', () => {
  const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const project = (ownerSub = OWNER) =>
    service.createProject({
      transaction: {} as Transaction,
      ownerSub,
      fileName: 'synthetic.zip',
      fileSize: FILE.length,
      intent: {
        projectId,
        ownerName: 'Synthetic admin',
        target: { kind: 'NEW', name: 'Synthetic draft' },
      },
    });
  const directory = (uploadId: string) =>
    path.join(root, 'project-v3', uploadId);

  it('counts a malformed v3 record using its durable declared size and actor', async () => {
    service = createService({
      maxActiveSessionsPerUser: 2,
      maxActiveBytesTotal: FILE.length * 2,
    });
    await service.init();
    const first = await project();
    const recordPath = path.join(directory(first.uploadId), 'session.json');
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    await writeFile(recordPath, JSON.stringify({ ...record, fileSize: 1 }));
    await project();
    await expectCode(project(), 'TOO_MANY_SESSIONS');
    await expectCode(project('other-owner'), 'INSUFFICIENT_STORAGE');
    expect(intents.get(first.uploadId)?.declaredSize).toBe(FILE.length);
  });

  it.each([
    'EISDIR',
    'EBUSY',
    'EACCES',
    'EPERM',
    'EIO',
    'ENOTDIR',
    'ELOOP',
    'UNKNOWN',
  ])(
    'isolates local cleanup %s while reconciling an independent orphan',
    async (code) => {
      const blocked = await project();
      const orphan = await project('other-owner');
      await rm(directory(orphan.uploadId), { recursive: true });
      projectEntryErrors.set(blocked.uploadId, code);
      now += config().sessionTtlMs + 1;
      await service.cleanup();
      expect(intents.get(blocked.uploadId)?.state).toBe('PENDING');
      expect(intents.get(orphan.uploadId)?.state).toBe('EXPIRED');
      expect(await stat(directory(blocked.uploadId))).toBeDefined();
    }
  );

  it('suspends reconciliation on EMFILE rather than treating entries as absent', async () => {
    const blocked = await project();
    const orphan = await project('other-owner');
    await rm(directory(orphan.uploadId), { recursive: true });
    projectEntryErrors.set(blocked.uploadId, 'EMFILE');
    now += config().sessionTtlMs + 1;
    await expect(service.cleanup()).rejects.toMatchObject({ code: 'EMFILE' });
    expect(intents.get(blocked.uploadId)?.state).toBe('PENDING');
    expect(intents.get(orphan.uploadId)?.state).toBe('PENDING');
  });

  it('suspends reconciliation on an unexpected unclassified entry error', async () => {
    const blocked = await project();
    const orphan = await project('other-owner');
    await rm(directory(orphan.uploadId), { recursive: true });
    let inject = false;
    service = createService(
      {},
      {
        lstatProjectEntry: async (entry) => {
          if (inject && path.basename(entry) === blocked.uploadId)
            throw new Error('Synthetic unclassified failure');
          return lstat(entry);
        },
      }
    );
    await service.init();
    inject = true;
    now += config().sessionTtlMs + 1;
    await expect(service.cleanup()).rejects.toThrow(
      'Synthetic unclassified failure'
    );
    expect(intents.get(blocked.uploadId)?.state).toBe('PENDING');
    expect(intents.get(orphan.uploadId)?.state).toBe('PENDING');
  });

  it('reconciles a genuinely missing session after the final storage check', async () => {
    const missing = await project();
    const present = await project('other-owner');
    await rm(directory(missing.uploadId), { recursive: true });
    now += config().sessionTtlMs + 1;
    await service.cleanup();
    expect(intents.get(missing.uploadId)?.state).toBe('EXPIRED');
    expect(intents.get(present.uploadId)?.state).toBe('EXPIRED');
  });

  it('bounds malformed-entry diagnostics across cleanup paths and resets next pass', async () => {
    service = createService({
      maxActiveSessionsPerUser: 20,
      maxActiveBytesTotal: 100_000,
    });
    await service.init();
    const ids: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const session = await project(`owner-${index}`);
      ids.push(session.uploadId);
      if (index < 6) {
        await rm(directory(session.uploadId), { recursive: true });
        await writeFile(directory(session.uploadId), 'unknown synthetic file');
      } else {
        const metadata = path.join(directory(session.uploadId), 'session.json');
        await rm(metadata);
        await mkdir(metadata);
      }
    }
    now += config().sessionTtlMs + 1;
    const warnings = logger.warn as jest.Mock;
    for (let pass = 0; pass < 2; pass += 1) {
      warnings.mockClear();
      await service.cleanup();
      expect(warnings).toHaveBeenCalledTimes(5);
      for (const [details, message] of warnings.mock.calls) {
        expect(Object.keys(details).sort()).toEqual(
          expect.arrayContaining(['uploadId'])
        );
        expect(JSON.stringify({ details, message })).not.toMatch(
          /Synthetic draft|Private draft|session\.json|unknown synthetic file/
        );
      }
    }
    expect(intents.get(ids[0])?.state).toBe('PENDING');
    expect(await readFile(directory(ids[0]), 'utf8')).toBe(
      'unknown synthetic file'
    );
  });

  it('rejects v3 access at the exact half-open expiry boundary', async () => {
    const session = await project();
    const expiry = intents.get(session.uploadId)?.expiresAt.getTime();
    if (!expiry) throw new Error('Missing synthetic expiry');
    now = expiry - 1;
    await expect(
      service.get(session.uploadId, OWNER, projectId)
    ).resolves.toMatchObject({
      uploadId: session.uploadId,
    });
    now = expiry;
    await expectCode(
      service.get(session.uploadId, OWNER, projectId),
      'SESSION_NOT_FOUND'
    );
    expect(await service.listForOwner(OWNER, projectId)).toEqual([]);
    await expectCode(
      put(session.uploadId, 0, { projectId }),
      'SESSION_NOT_FOUND'
    );
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
    now = expiry + 1;
    await expectCode(
      service.get(session.uploadId, OWNER, projectId),
      'SESSION_NOT_FOUND'
    );
  });

  it('keeps database expiry authoritative over shortened and extended JSON expiry', async () => {
    const session = await project();
    const recordPath = path.join(directory(session.uploadId), 'session.json');
    const original = JSON.parse(await readFile(recordPath, 'utf8'));
    const expiry = intents.get(session.uploadId)?.expiresAt.getTime();
    if (!expiry) throw new Error('Missing synthetic expiry');
    await writeFile(
      recordPath,
      JSON.stringify({
        ...original,
        expiresAt: new Date(now - 1000).toISOString(),
      })
    );
    now = expiry - 1;
    await expect(
      service.get(session.uploadId, OWNER, projectId)
    ).resolves.toMatchObject({
      uploadId: session.uploadId,
    });
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
    await writeFile(
      recordPath,
      JSON.stringify({
        ...original,
        expiresAt: new Date(expiry + 1_000_000).toISOString(),
      })
    );
    now = expiry;
    await expectCode(
      service.get(session.uploadId, OWNER, projectId),
      'SESSION_NOT_FOUND'
    );
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
  });

  it('rechecks storage after an ENOENT when the root changed mid-pass', async () => {
    const session = await project();
    await rm(directory(session.uploadId), { recursive: true });
    const original = `${root}-original`;
    const sentinel = path.join(root, 'project-v3', 'sentinel');
    await writeFile(sentinel, 'retain');
    let replaced = false;
    service = createService(
      {},
      {
        lstatProjectEntry: async (entry) => {
          if (
            path.basename(entry) === session.uploadId &&
            !replaced &&
            now >= Date.parse('2026-01-01T00:01:00Z')
          ) {
            await rename(root, original);
            await mkdir(path.join(root, 'project-v3'), { recursive: true });
            await copyFile(
              path.join(original, '.project-import-storage.json'),
              path.join(root, '.project-import-storage.json')
            );
            replaced = true;
            throw Object.assign(new Error('Synthetic missing entry'), {
              code: 'ENOENT',
            });
          }
          return lstat(entry);
        },
      }
    );
    await service.init();
    try {
      now += config().sessionTtlMs + 1;
      await expect(service.cleanup()).rejects.toThrow(
        /identity does not match/
      );
      expect(intents.get(session.uploadId)?.state).toBe('PENDING');
      expect(
        await readFile(path.join(original, 'project-v3', 'sentinel'), 'utf8')
      ).toBe('retain');
    } finally {
      if (replaced) {
        await rm(root, { recursive: true, force: true });
        await rename(original, root);
      }
    }
  });

  it('requires the health probe before orphan expiry', async () => {
    const session = await project();
    await rm(directory(session.uploadId), { recursive: true });
    let failProbe = false;
    service = createService(
      {},
      {
        storageHealthProbe: async () => {
          if (failProbe)
            throw Object.assign(new Error('Synthetic write failure'), {
              code: 'EIO',
            });
        },
      }
    );
    await service.init();
    now += config().sessionTtlMs + 1;
    failProbe = true;
    await expect(service.cleanup()).rejects.toMatchObject({ code: 'EIO' });
    expect(intents.get(session.uploadId)?.state).toBe('PENDING');
  });

  it('protects an in-flight chunk from orphan reconciliation until its barrier releases', async () => {
    let target = '';
    service = createService(
      {},
      {
        lstatProjectEntry: async (entry) => {
          if (
            path.basename(entry) === target &&
            now >= Date.parse('2026-01-01T00:01:00Z')
          )
            throw Object.assign(new Error('Synthetic missing entry'), {
              code: 'ENOENT',
            });
          return lstat(entry);
        },
      }
    );
    await service.init();
    const session = await project();
    target = session.uploadId;
    const data = chunkOf(0);
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    async function* heldBody() {
      entered();
      await gate;
      yield new Uint8Array(data);
    }
    const pending = service.putChunk({
      uploadId: session.uploadId,
      ownerSub: OWNER,
      projectId,
      index: '0',
      chunkCount: '3',
      sha256: sha(data),
      contentLength: String(data.length),
      body: heldBody(),
    });
    try {
      await started;
      now += config().sessionTtlMs;
      await service.cleanup();
      expect(intents.get(session.uploadId)?.state).toBe('PENDING');
    } finally {
      release();
    }
    await expectCode(pending, 'SESSION_NOT_FOUND');
    await service.cleanup();
    expect(intents.get(session.uploadId)?.state).toBe('EXPIRED');
  });
});
