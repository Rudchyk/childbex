import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/** Path containment must treat `..private` as a child name, not `..`. */
export const isPathWithin = (child: string, parent: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

const overlaps = (left: string, right: string) =>
  isPathWithin(left, right) || isPathWithin(right, left);

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const lstatIfPresent = async (file: string) => {
  try {
    return await lstat(file);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
};

/** Resolve symlinked ancestors even when the last path component is absent. */
export const canonicalFuturePath = async (input: string): Promise<string> => {
  let current = path.resolve(input);
  const absent: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(current), ...absent.reverse());
    } catch (error) {
      if (!missing(error)) throw error;
      const entry = await lstatIfPresent(current);
      if (entry?.isSymbolicLink()) {
        throw new Error('Unresolvable symbolic link in upload storage path');
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      absent.push(path.basename(current));
      current = parent;
    }
  }
};

const namespacePaths = (root: string) => [
  root,
  path.join(root, 'project-v2'),
  path.join(root, 'project-v3'),
];

const assertNoNamespaceLink = async (directory: string) => {
  const entry = await lstatIfPresent(directory);
  if (entry?.isSymbolicLink()) {
    throw new Error('Upload storage namespace must not be a symbolic link');
  }
  if (entry && !entry.isDirectory()) {
    throw new Error('Upload storage namespace must be a directory');
  }
};

const assertStorageTree = async (
  directory: string,
  publicRoots: string[]
): Promise<void> => {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const child = path.join(directory, entry.name);
    const info = await lstat(child);
    if (info.isSymbolicLink()) {
      throw new Error('Upload storage must not contain a symbolic link');
    }
    if (!info.isDirectory()) continue;
    const canonical = await canonicalFuturePath(child);
    if (publicRoots.some((pub) => overlaps(canonical, pub))) {
      throw new Error(
        'UPLOAD_SESSIONS_DIR must not overlap a publicly served directory'
      );
    }
    await assertStorageTree(child, publicRoots);
  }
};

/** Inspect symlinks already present in static trees before opening the port. */
const assertPublicTree = async (
  directory: string,
  privateRoots: string[],
  visited: Set<string>
): Promise<void> => {
  const canonical = await canonicalFuturePath(directory);
  if (privateRoots.some((root) => overlaps(canonical, root))) {
    throw new Error(
      'UPLOAD_SESSIONS_DIR must not overlap a publicly served directory'
    );
  }
  let info;
  try {
    info = await stat(directory);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  if (!info.isDirectory() || visited.has(canonical)) return;
  visited.add(canonical);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      await assertPublicTree(
        path.join(directory, entry.name),
        privateRoots,
        visited
      );
    }
  }
};

/** Fails closed before cleanup or HTTP startup on unsafe storage/static paths. */
export const assertPrivateUploadStorage = async (
  storageRoot: string,
  publicRoots: string[]
) => {
  const namespaces = namespacePaths(storageRoot);
  for (const directory of namespaces) await assertNoNamespaceLink(directory);
  const privateRoots = await Promise.all(namespaces.map(canonicalFuturePath));
  const canonicalPublicRoots = await Promise.all(
    publicRoots.map(canonicalFuturePath)
  );
  for (const privateRoot of privateRoots) {
    if (canonicalPublicRoots.some((pub) => overlaps(privateRoot, pub))) {
      throw new Error(
        'UPLOAD_SESSIONS_DIR must not overlap a publicly served directory'
      );
    }
  }
  await assertStorageTree(storageRoot, canonicalPublicRoots);
  const visited = new Set<string>();
  for (const directory of publicRoots) {
    await assertPublicTree(directory, privateRoots, visited);
  }
};

/** Check the path sendFile/express.static will resolve, including late symlinks. */
export const mayServePublicPath = async (
  publicRoot: string,
  requestPath: string,
  storageRoot: string,
  directoryIndex: boolean
): Promise<boolean> => {
  try {
    const decoded = decodeURIComponent(requestPath);
    if (decoded.includes('\0')) return false;
    const root = path.resolve(publicRoot);
    const candidate = path.resolve(root, `.${path.sep}${decoded}`);
    if (!isPathWithin(candidate, root)) return false;
    const privateRoots = await Promise.all(
      namespacePaths(storageRoot).map(canonicalFuturePath)
    );
    const check = async (file: string) => {
      const canonical = await canonicalFuturePath(file);
      if (privateRoots.some((privateRoot) => overlaps(canonical, privateRoot)))
        return false;
      const relative = path.relative(root, file);
      let current = root;
      for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
        if (part) current = path.join(current, part);
        const entry = await lstatIfPresent(current);
        if (entry?.isSymbolicLink()) {
          const target = await canonicalFuturePath(current);
          if (privateRoots.some((privateRoot) => overlaps(target, privateRoot)))
            return false;
        }
      }
      return true;
    };
    if (!(await check(candidate))) return false;
    if (directoryIndex) {
      const info = await stat(candidate).catch((error) => {
        if (missing(error)) return null;
        throw error;
      });
      if (info?.isDirectory()) return check(path.join(candidate, 'index.html'));
    }
    return true;
  } catch {
    return false;
  }
};
