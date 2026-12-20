import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

const MARKER = '.project-import-storage.json';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface StorageMarker {
  id: string;
  canonicalRoot: string;
  device: string;
  inode: string;
  namespaceDevice: string;
  namespaceInode: string;
}

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const rootIdentity = async (root: string) => {
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('Project upload storage root is unsafe');
  return {
    canonicalRoot: await realpath(root),
    device: info.dev.toString(),
    inode: info.ino.toString(),
  };
};

const readMarker = async (root: string): Promise<StorageMarker | null> => {
  const file = path.join(root, MARKER);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024)
    throw new Error('Project upload storage marker is unsafe');
  const marker = JSON.parse(await readFile(file, 'utf8')) as StorageMarker;
  if (
    !marker ||
    !UUID.test(marker.id) ||
    typeof marker.canonicalRoot !== 'string' ||
    typeof marker.device !== 'string' ||
    typeof marker.inode !== 'string' ||
    typeof marker.namespaceDevice !== 'string' ||
    typeof marker.namespaceInode !== 'string'
  )
    throw new Error('Project upload storage marker is invalid');
  return marker;
};

const probeStorage = async (directory: string) => {
  const file = path.join(directory, `.health-${randomUUID()}`);
  const challenge = randomUUID();
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(challenge);
    await handle.datasync();
    await handle.close();
    if ((await readFile(file, 'utf8')) !== challenge)
      throw new Error('Project upload storage health check failed');
  } finally {
    await handle.close().catch(() => undefined);
    await rm(file, { force: true });
  }
};

/** A database-bound marker distinguishes the expected storage from a fresh
 * empty mountpoint. Physical directory identity detects replacement even if
 * the marker was copied to a different directory. */
export const checkProjectUploadStorage = async (
  root: string,
  expectedIds: readonly string[],
  allowInitialize: boolean,
  probe: boolean,
  healthProbe: (directory: string) => Promise<void> = probeStorage
): Promise<string> => {
  if (expectedIds.length > 1 || expectedIds.some((id) => !UUID.test(id)))
    throw new Error('Project upload storage identity is ambiguous');
  const before = await rootIdentity(root);
  const namespace = path.join(root, 'project-v3');
  let namespaceInfo;
  try {
    namespaceInfo = await lstat(namespace);
  } catch (error) {
    if (!missing(error)) throw error;
    if (expectedIds.length || !allowInitialize)
      throw new Error('Project upload storage namespace is unavailable');
    await mkdir(namespace, { mode: 0o700 });
    namespaceInfo = await lstat(namespace);
  }
  if (!namespaceInfo.isDirectory() || namespaceInfo.isSymbolicLink())
    throw new Error('Project upload storage namespace is unsafe');
  const namespaceStats = await lstat(namespace, { bigint: true });
  const namespaceDevice = namespaceStats.dev.toString();
  const namespaceInode = namespaceStats.ino.toString();

  let marker = await readMarker(root);
  if (!marker) {
    if (expectedIds.length || !allowInitialize)
      throw new Error('Project upload storage identity is unavailable');
    marker = { ...before, namespaceDevice, namespaceInode, id: randomUUID() };
    const handle = await open(path.join(root, MARKER), 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(marker));
      await handle.datasync();
    } finally {
      await handle.close();
    }
  }
  if (
    expectedIds.some((id) => id !== marker.id) ||
    marker.canonicalRoot !== before.canonicalRoot ||
    marker.device !== before.device ||
    marker.inode !== before.inode ||
    marker.namespaceDevice !== namespaceDevice ||
    marker.namespaceInode !== namespaceInode
  )
    throw new Error('Project upload storage identity does not match');
  if (probe) await healthProbe(namespace);
  const after = await rootIdentity(root);
  const namespaceAfter = await lstat(namespace, { bigint: true });
  if (
    after.canonicalRoot !== before.canonicalRoot ||
    after.device !== before.device ||
    after.inode !== before.inode ||
    !namespaceAfter.isDirectory() ||
    namespaceAfter.isSymbolicLink() ||
    namespaceAfter.dev.toString() !== namespaceDevice ||
    namespaceAfter.ino.toString() !== namespaceInode
  )
    throw new Error('Project upload storage changed during verification');
  return marker.id;
};
