import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { Readable, pipeline } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import * as tarStream from 'tar-stream';
import unbzip2 from 'unbzip2-stream';
import { XzReadableStream } from 'xz-decompress';
import StreamZip from 'node-stream-zip';
import { ArchiveError } from './archive.errors';
import type { ArchiveFormat } from './archive.detect';
import type { ExtractionSink } from './archive.entries';

const noop = () => undefined;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

/** Verify the central-directory CRC over the actual uncompressed bytes.
 * node-stream-zip skips its own CRC check for data-descriptor entries. */
async function* verifyZipCrc(
  source: AsyncIterable<Buffer | Uint8Array>,
  expected: number
): AsyncGenerator<Buffer | Uint8Array> {
  let crc = 0xffffffff;
  for await (const chunk of source) {
    for (const byte of chunk)
      crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    yield chunk;
  }
  if ((crc ^ 0xffffffff) >>> 0 !== expected)
    throw new ArchiveError('CORRUPT_ARCHIVE', 'ZIP entry CRC does not match.');
}

type TarFormat = Exclude<ArchiveFormat, 'zip'>;

/** Opens the archive as a stream of raw tar bytes. */
const openTarInput = (archivePath: string, format: TarFormat): Readable => {
  const source = createReadStream(archivePath);
  switch (format) {
    case 'tar':
      return source;
    case 'tar.gz':
      return pipeline(source, createGunzip(), noop);
    case 'tar.bz2': {
      const bz = unbzip2();
      source.on('error', (err) => bz.emit('error', err));
      return new Readable().wrap(source.pipe(bz));
    }
    case 'tar.xz': {
      const web = Readable.toWeb(
        source
      ) as unknown as ReadableStream<Uint8Array>;
      return Readable.fromWeb(
        new XzReadableStream(web) as unknown as NodeWebReadableStream
      );
    }
  }
};

// tar-stream's bundled typings rely on streamx, which ships no types;
// describe the members used here.
interface TarEntry extends AsyncIterable<Buffer> {
  header: tarStream.Header;
  resume(): void;
}
interface TarExtract extends AsyncIterable<TarEntry> {
  destroy(error?: unknown): void;
}

export const extractTar = async (
  archivePath: string,
  format: TarFormat,
  sink: ExtractionSink,
  signal: AbortSignal
): Promise<void> => {
  const input = openTarInput(archivePath, format);
  // Old v7 tars have no `ustar` magic; header checksums are still verified.
  const extractStream = tarStream.extract({
    allowUnknownFormat: true,
  } as Parameters<typeof tarStream.extract>[0]);
  const extract = extractStream as unknown as TarExtract;
  const abort = () => extract.destroy(signal.reason);
  input.on('error', (err) => extract.destroy(err));
  signal.addEventListener('abort', abort, { once: true });
  input.pipe(extractStream as unknown as NodeJS.WritableStream);

  try {
    for await (const entry of extract) {
      const { header } = entry;
      let written: string | null = null;
      switch (header.type) {
        case 'file':
        case 'contiguous-file':
          written = await sink.addFile(
            header.name,
            header.size,
            async () => entry
          );
          break;
        case 'directory':
          sink.addDirectory(header.name, header.size);
          break;
        case 'symlink':
        case 'link':
          sink.addLink(
            header.name,
            header.linkname ?? '',
            header.type === 'symlink' ? 'symlink' : 'hardlink'
          );
          break;
        default:
          sink.rejectEntryType(header.name, header.type ?? 'unknown');
      }
      if (!written) entry.resume();
    }
  } finally {
    signal.removeEventListener('abort', abort);
    input.destroy();
  }
};

/** The ZIP library indexes names in an object, so strict mode uses its
 * per-central-directory-entry event instead and verifies each local header. */
const verifyZipLocalHeader = async (
  file: Awaited<ReturnType<typeof open>>,
  entry: StreamZip.ZipEntry,
  archiveSize: number
) => {
  const unsafe = () =>
    new ArchiveError(
      'CORRUPT_ARCHIVE',
      'ZIP inventory does not match its local entry.'
    );
  if (
    !Number.isSafeInteger(entry.offset) ||
    entry.offset < 0 ||
    entry.name.includes('\ufffd')
  )
    throw unsafe();
  const header = Buffer.alloc(30);
  if (
    (await file.read(header, 0, 30, entry.offset)).bytesRead !== 30 ||
    header.readUInt32LE(0) !== 0x04034b50
  )
    throw unsafe();
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const name = Buffer.alloc(nameLength);
  if (
    (await file.read(name, 0, nameLength, entry.offset + 30)).bytesRead !==
      nameLength ||
    name.toString('utf8') !== entry.name ||
    header.readUInt16LE(6) !== entry.flags ||
    header.readUInt16LE(8) !== entry.method ||
    !Number.isSafeInteger(
      entry.offset + 30 + nameLength + extraLength + entry.compressedSize
    ) ||
    entry.offset + 30 + nameLength + extraLength + entry.compressedSize >
      archiveSize
  )
    throw unsafe();
  const localSize = header.readUInt32LE(22);
  const localCompressed = header.readUInt32LE(18);
  if (
    !(entry.flags & 0x8) &&
    ((localSize !== 0xffffffff && localSize !== entry.size) ||
      (localCompressed !== 0xffffffff &&
        localCompressed !== entry.compressedSize))
  )
    throw unsafe();
};

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const ZIP_HOST_UNIX = 3;

/** Reject a central directory whose declared count hides additional records. */
const verifyZipCentralEnvelope = async (
  file: Awaited<ReturnType<typeof open>>,
  entries: readonly StreamZip.ZipEntry[]
) => {
  const invalid = () =>
    new ArchiveError(
      'CORRUPT_ARCHIVE',
      'ZIP central-directory inventory is incomplete.'
    );
  const size = (await file.stat()).size;
  const tailSize = Math.min(size, 65557);
  const tail = Buffer.alloc(tailSize);
  if (
    (await file.read(tail, 0, tailSize, size - tailSize)).bytesRead !== tailSize
  )
    throw invalid();
  let end = -1;
  for (let offset = tailSize - 22; offset >= 0; offset--) {
    if (
      tail.readUInt32LE(offset) === 0x06054b50 &&
      offset + 22 + tail.readUInt16LE(offset + 20) === tailSize
    ) {
      end = offset;
      break;
    }
  }
  if (
    end < 0 ||
    tail.readUInt16LE(end + 4) !== 0 ||
    tail.readUInt16LE(end + 6) !== 0 ||
    tail.readUInt16LE(end + 8) !== tail.readUInt16LE(end + 10) ||
    tail.readUInt16LE(end + 10) === 0xffff
  )
    throw invalid();
  const count = tail.readUInt16LE(end + 10);
  const centralSize = tail.readUInt32LE(end + 12);
  const centralStart = tail.readUInt32LE(end + 16);
  const endAbsolute = size - tailSize + end;
  if (
    centralSize === 0xffffffff ||
    centralStart === 0xffffffff ||
    count !== entries.length ||
    centralStart + centralSize !== endAbsolute
  )
    throw invalid();
  let cursor = centralStart;
  for (const entry of entries) {
    const fields = entry as StreamZip.ZipEntry & {
      headerOffset: number;
      fnameLen: number;
      extraLen: number;
      comLen: number;
    };
    if (fields.headerOffset !== cursor) throw invalid();
    cursor += 46 + fields.fnameLen + fields.extraLen + fields.comLen;
  }
  if (cursor !== endAbsolute) throw invalid();
  return centralStart;
};

export const extractZip = async (
  archivePath: string,
  sink: ExtractionSink,
  signal: AbortSignal
): Promise<void> => {
  // Name validation is done by the sink so every format reports it the same way.
  const zip = new StreamZip.async({
    file: archivePath,
    skipEntryNameValidation: true,
  });
  // Attach a rejection observer before the second file open can suspend us.
  // Keep the original promise to propagate the failure at the normal point.
  const readerReady = zip.entriesCount;
  void readerReady.catch(noop);
  const inventory: StreamZip.ZipEntry[] = [];
  if (sink.strict) zip.on('entry', (entry) => inventory.push(entry));
  let file: Awaited<ReturnType<typeof open>> | null = null;
  try {
    file = sink.strict ? await open(archivePath, 'r') : null;
    let centralStart = file ? (await file.stat()).size : 0;
    const entries = sink.strict
      ? inventory
      : Object.values(await zip.entries());
    if (sink.strict) {
      const declaredCount = await readerReady;
      if (inventory.length !== declaredCount)
        throw new ArchiveError(
          'CORRUPT_ARCHIVE',
          'ZIP central-directory inventory is incomplete.'
        );
      centralStart = await verifyZipCentralEnvelope(
        file as Awaited<ReturnType<typeof open>>,
        inventory
      );
    }
    sink.checkDeclaredTotals(
      entries.length,
      entries.reduce((sum, e) => sum + (e.isDirectory ? 0 : e.size), 0)
    );
    for (const entry of entries) {
      signal.throwIfAborted();
      if (file) await verifyZipLocalHeader(file, entry, centralStart);
      if (entry.encrypted) {
        throw new ArchiveError(
          'UNSUPPORTED_FORMAT',
          'Encrypted (password-protected) archives are not supported.'
        );
      }
      const { attr = 0, verMade = 0 } = entry as unknown as {
        attr?: number;
        verMade?: number;
      };
      const unixMode =
        sink.strict || verMade >> 8 === ZIP_HOST_UNIX
          ? (attr >>> 16) & S_IFMT
          : 0;

      if (
        sink.strict &&
        unixMode !== 0 &&
        unixMode !== S_IFREG &&
        unixMode !== S_IFDIR &&
        unixMode !== S_IFLNK
      )
        sink.rejectEntryType(entry.name, `mode ${unixMode.toString(8)}`);

      if (
        (entry.isDirectory || unixMode === S_IFDIR) &&
        !(sink.strict && unixMode === S_IFLNK)
      ) {
        sink.addDirectory(entry.name, entry.size + entry.compressedSize);
      } else if (unixMode === S_IFLNK) {
        const target = sink.strict
          ? ''
          : entry.size <= 4096
          ? (await zip.entryData(entry)).toString('utf8')
          : '';
        sink.addLink(entry.name, target, 'symlink');
      } else if (unixMode === 0 || unixMode === S_IFREG) {
        const centralCrc = entry.crc;
        await sink.addFile(entry.name, entry.size, async () => {
          const stream = (await zip.stream(entry)) as Readable;
          return sink.strict ? verifyZipCrc(stream, centralCrc) : stream;
        });
      }
    }
    sink.verifyProcessedCount(entries.length);
  } finally {
    try {
      await file?.close();
    } finally {
      await zip.close().catch(noop);
    }
  }
};
