import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import dicomParser from 'dicom-parser';
import { archiveLimits } from '../archive/archive.service';
import { StrictImportError, type StrictInstance, validUid } from './manifest';
import {
  elementComplete,
  inspectPart10Meta,
  scanTopLevel,
} from './strict-elements';

const DICOMDIR_CLASS = '1.2.840.10008.1.3.10';
const CT_CLASS = '1.2.840.10008.5.1.4.1.1.2';
const IMPLICIT_LE = '1.2.840.10008.1.2';
const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const DEFLATED_LE = '1.2.840.10008.1.2.1.99';
const KNOWN_IMAGE_CLASSES = new Set([
  CT_CLASS,
  '1.2.840.10008.5.1.4.1.1.2.1', // Enhanced CT
  '1.2.840.10008.5.1.4.1.1.4', // MR
  '1.2.840.10008.5.1.4.1.1.1', // CR
  '1.2.840.10008.5.1.4.1.1.7', // Secondary Capture
]);
// These DICOM single-byte repertoires retain ASCII in the GL range. For
// identity fields we accept that common subset only unless decoding is
// explicitly supported below; PN remains diagnostic when its bytes differ.
const ASCII_COMPATIBLE_SINGLE_BYTE = new Set([
  'ISO_IR 6',
  'ISO_IR 100',
  'ISO_IR 101',
  'ISO_IR 109',
  'ISO_IR 110',
  'ISO_IR 126',
  'ISO_IR 127',
  'ISO_IR 138',
  'ISO_IR 144',
  'ISO_IR 148',
  'ISO_IR 166',
]);

type DataSet = dicomParser.DataSet;
export type StrictCandidate =
  | {
      readonly kind: 'IMAGE';
      readonly instance: StrictInstance;
      readonly patient: PatientEvidence;
      readonly reason?: string;
    }
  | {
      readonly kind: 'EXCLUDED_DICOMDIR' | 'NON_DICOM';
      readonly reason: string;
    };

export interface PatientEvidence {
  readonly patientId: string | null;
  readonly issuer: string | null;
  readonly birthDate: string | null;
  readonly patientName: string | null;
  readonly patientNameUnverifiable: boolean;
}

/** UI values are inspected as bytes; legacy metadata normalization is untouched. */
export const strictUid = (
  data: DataSet,
  tag: string,
  required = true
): string | null => {
  const element = data.elements[tag];
  if (!element) {
    if (required) throw new StrictImportError('INVALID_UID');
    return null;
  }
  if (!elementComplete(element, data.byteArray.length))
    throw new StrictImportError('INVALID_UID');
  const raw = data.byteArray.subarray(
    element.dataOffset,
    element.dataOffset + element.length
  );
  if (
    raw.length !== element.length ||
    !raw.length ||
    raw.length > 64 ||
    raw.length % 2 !== 0
  )
    throw new StrictImportError('INVALID_UID');
  const padded = raw[raw.length - 1] === 0;
  const significant = padded ? raw.subarray(0, -1) : raw;
  if (padded && significant.length % 2 !== 1)
    throw new StrictImportError('INVALID_UID');
  for (const byte of significant) {
    if (byte !== 46 && (byte < 48 || byte > 57))
      throw new StrictImportError('INVALID_UID');
  }
  const value = Buffer.from(significant).toString('ascii');
  if (!validUid(value)) throw new StrictImportError('INVALID_UID');
  return value;
};

const textValue = (
  data: DataSet,
  tag: string,
  charset: string
): string | null => {
  const element = data.elements[tag];
  if (!element) return null;
  if (!elementComplete(element, data.byteArray.length))
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  const raw = data.byteArray.subarray(
    element.dataOffset,
    element.dataOffset + element.length
  );
  if (raw.length !== element.length || raw.length % 2 !== 0)
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  const encoding =
    charset === 'ISO_IR 192'
      ? 'utf-8'
      : charset === 'ISO_IR 100'
      ? 'latin1'
      : 'ascii';
  let value: string;
  try {
    value =
      encoding === 'utf-8'
        ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
        : Buffer.from(raw).toString(encoding);
  } catch {
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  }
  if (encoding === 'ascii' && [...raw].some((byte) => byte > 127))
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  if (value.includes('\ufeff'))
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  // DICOM text VRs use one trailing space for even-length padding. Preserve
  // significant whitespace: never trim arbitrary leading/internal characters.
  if (value.endsWith(' ')) value = value.slice(0, -1);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value))
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  return value || null;
};

const patientEvidence = (data: DataSet): PatientEvidence => {
  let charset: string;
  try {
    charset = textValue(data, 'x00080005', 'ISO_IR 6') || 'ISO_IR 6';
  } catch {
    if (data.elements.x00100020 || data.elements.x00100021)
      throw new StrictImportError('MALFORMED_PATIENT_METADATA');
    charset = 'UNVERIFIABLE';
  }
  const supported =
    ASCII_COMPATIBLE_SINGLE_BYTE.has(charset) || charset === 'ISO_IR 192';
  if (!supported && (data.elements.x00100020 || data.elements.x00100021))
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  const patientId = supported ? textValue(data, 'x00100020', charset) : null;
  const issuer = supported ? textValue(data, 'x00100021', charset) : null;
  let patientName: string | null = null;
  let patientNameUnverifiable = false;
  if (data.elements.x00100010) {
    if (supported) {
      try {
        patientName = textValue(data, 'x00100010', charset);
      } catch {
        patientNameUnverifiable = true;
      }
    } else patientNameUnverifiable = true;
  }
  const birthDate = textValue(data, 'x00100030', 'ISO_IR 6');
  if (birthDate && !/^\d{8}$/.test(birthDate))
    throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  if (birthDate) {
    const year = Number(birthDate.slice(0, 4));
    const month = Number(birthDate.slice(4, 6));
    const day = Number(birthDate.slice(6, 8));
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() + 1 !== month ||
      date.getUTCDate() !== day
    )
      throw new StrictImportError('MALFORMED_PATIENT_METADATA');
  }
  return { patientId, issuer, patientName, birthDate, patientNameUnverifiable };
};

/** No demographic value is returned in the diagnostic counts. */
export const checkPatientConsistency = (items: readonly PatientEvidence[]) => {
  const ids = new Set(
    items.map((item) => item.patientId).filter((v): v is string => v !== null)
  );
  const issuers = new Set(
    items
      .filter((item) => item.patientId !== null)
      .map((item) => item.issuer)
      .filter((v): v is string => v !== null)
  );
  const dates = new Set(
    items.map((item) => item.birthDate).filter((v): v is string => v !== null)
  );
  if (ids.size > 1 || issuers.size > 1 || dates.size > 1)
    throw new StrictImportError('PATIENT_METADATA_CONFLICT');
  return {
    missingPatientId: items.filter((item) => item.patientId === null).length,
    missingIssuer: items.filter(
      (item) => item.patientId !== null && item.issuer === null
    ).length,
    differingNames:
      new Set(items.map((item) => item.patientName).filter(Boolean)).size > 1,
    undecodablePatientNames: items.filter(
      (item) => item.patientNameUnverifiable
    ).length,
  };
};

const hasPart10 = (bytes: Uint8Array) =>
  bytes.length >= 132 &&
  Buffer.from(bytes.subarray(128, 132)).toString('ascii') === 'DICM';

const suspectDamagedPart10 = (bytes: Buffer) =>
  bytes.length >= 136 &&
  (bytes.subarray(0, 128).every((byte) => byte === 0) ||
    (bytes.readUInt16LE(132) === 2 && bytes.readUInt16LE(134) === 0));

const definiteAuxiliary = (bytes: Uint8Array) => {
  const head = Buffer.from(bytes.subarray(0, 8));
  return (
    head.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    head.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    head.subarray(0, 4).toString('ascii') === '%PDF' ||
    ['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString('ascii')) ||
    head.subarray(0, 4).equals(Buffer.from([0, 5, 22, 7])) || // AppleDouble
    head
      .subarray(0, 8)
      .equals(Buffer.from([208, 207, 17, 224, 161, 177, 26, 225])) || // OLE
    (bytes.length >= 8 && head.subarray(4, 8).toString('ascii') === 'Bud1') || // .DS_Store
    // Standard DICOM element tags contain binary group/element bytes; a
    // strictly printable text file has positive evidence of being auxiliary.
    (bytes.length > 0 &&
      bytes.every(
        (byte) =>
          byte === 9 ||
          byte === 10 ||
          byte === 13 ||
          (byte >= 32 && byte <= 126)
      ))
  );
};

const parseWithFallback = (bytes: Buffer, transferSyntax?: string) => {
  try {
    return {
      data: dicomParser.parseDicom(
        bytes,
        transferSyntax ? { TransferSyntaxUID: transferSyntax } : undefined
      ),
      damagedPayload: false,
    };
  } catch {
    try {
      const options = transferSyntax
        ? { TransferSyntaxUID: transferSyntax, untilTag: 'x7fe00010' }
        : { untilTag: 'x7fe00010' };
      return {
        data: dicomParser.parseDicom(bytes, options),
        damagedPayload: true,
      };
    } catch {
      return null;
    }
  }
};

const parsedDataSet = (
  bytes: Buffer
): {
  data: DataSet;
  transferSyntax: string;
  part10: boolean;
  damagedPayload: boolean;
} => {
  if (hasPart10(bytes)) {
    const meta = inspectPart10Meta(bytes);
    const transferSyntax = strictUid(meta, 'x00020010') as string;
    if (transferSyntax === DEFLATED_LE)
      throw new StrictImportError('DEFLATED_TRANSFER_SYNTAX_UNSUPPORTED');
    const scan = scanTopLevel(bytes, meta.position, transferSyntax);
    const parsed = parseWithFallback(bytes);
    if (!parsed) throw new StrictImportError('UNIDENTIFIABLE_DICOM');
    return {
      ...parsed,
      transferSyntax,
      part10: true,
      damagedPayload:
        parsed.damagedPayload || (!!scan.pixel && !scan.pixelComplete),
    };
  }
  if (suspectDamagedPart10(bytes))
    throw new StrictImportError('UNIDENTIFIABLE_DICOM');
  if (definiteAuxiliary(bytes))
    throw new StrictImportError('CONFIRMED_NON_DICOM');
  const parsed: {
    data: DataSet;
    transferSyntax: string;
    damagedPayload: boolean;
  }[] = [];
  for (const transferSyntax of [IMPLICIT_LE, EXPLICIT_LE]) {
    try {
      const result = parseWithFallback(bytes, transferSyntax);
      if (!result) continue;
      const { data } = result;
      // A parse is only plausible if the mandatory hierarchy exists.
      strictUid(data, 'x0020000d');
      strictUid(data, 'x0020000e');
      strictUid(data, 'x00080018');
      const scan = scanTopLevel(bytes, 0, transferSyntax);
      parsed.push({
        ...result,
        transferSyntax,
        damagedPayload:
          result.damagedPayload || (!!scan.pixel && !scan.pixelComplete),
      });
    } catch {
      // Another interpretation may still be valid.
    }
  }
  if (parsed.length !== 1) throw new StrictImportError('UNIDENTIFIABLE_DICOM');
  return { ...parsed[0], part10: false };
};

const nativeUsability = (
  data: DataSet,
  transferSyntax: string,
  sopClass: string
): string | null => {
  if (
    ![IMPLICIT_LE, EXPLICIT_LE].includes(transferSyntax) ||
    sopClass !== CT_CLASS
  )
    return 'UNSUPPORTED_REPRESENTATION';
  const framesText = data.string('x00280008');
  if (framesText && !/^1 ?$/.test(framesText)) return 'UNSUPPORTED_FRAMES';
  const rows = data.uint16('x00280010');
  const columns = data.uint16('x00280011');
  const samples = data.uint16('x00280002');
  const bits = data.uint16('x00280100');
  const stored = data.uint16('x00280101');
  const highBit = data.uint16('x00280102');
  const signed = data.uint16('x00280103');
  const photo = data.string('x00280004')?.replace(/ $/, '');
  const numbers = (tag: string, count: number) => {
    const value = data.string(tag);
    if (!value) return null;
    const parts = value.split('\\');
    if (parts.length !== count || parts.some((part) => !part.trim()))
      return null;
    const values = parts.map(Number);
    return values.every(Number.isFinite) ? values : null;
  };
  const orientation = numbers('x00200037', 6);
  const position = numbers('x00200032', 3);
  const spacing = numbers('x00280030', 2);
  const dot = (a: number[], b: number[]) =>
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const validPlane =
    !!orientation &&
    Math.abs(dot(orientation.slice(0, 3), orientation.slice(0, 3)) - 1) <
      1e-3 &&
    Math.abs(dot(orientation.slice(3), orientation.slice(3)) - 1) < 1e-3 &&
    Math.abs(dot(orientation.slice(0, 3), orientation.slice(3))) < 1e-3;
  if (
    !rows ||
    !columns ||
    samples !== 1 ||
    bits !== 16 ||
    !stored ||
    stored > 16 ||
    highBit !== stored - 1 ||
    ![0, 1].includes(signed ?? -1) ||
    photo !== 'MONOCHROME2' ||
    !validPlane ||
    !position ||
    !spacing ||
    spacing.some((value) => value <= 0)
  )
    return 'UNSUPPORTED_REPRESENTATION';
  const expected = rows * columns * 2;
  if (!Number.isSafeInteger(expected)) return 'UNSUPPORTED_REPRESENTATION';
  const pixel = data.elements.x7fe00010;
  if (!pixel) return 'PIXEL_DATA_MISSING';
  if (pixel.encapsulatedPixelData) return 'UNSUPPORTED_REPRESENTATION';
  if (transferSyntax === EXPLICIT_LE && pixel.vr !== 'OW')
    return 'UNSUPPORTED_REPRESENTATION';
  if (!elementComplete(pixel, data.byteArray.length))
    return 'PIXEL_DATA_INCOMPLETE';
  if (pixel.length !== expected) return 'PIXEL_DATA_INCOMPLETE';
  return null;
};

export const classifyStrictBytes = (
  bytes: Buffer,
  filePath: string,
  fileId: string
): StrictCandidate => {
  let parsed: ReturnType<typeof parsedDataSet>;
  try {
    parsed = parsedDataSet(bytes);
  } catch (error) {
    if (
      error instanceof StrictImportError &&
      error.code === 'CONFIRMED_NON_DICOM'
    )
      return { kind: 'NON_DICOM', reason: 'CONFIRMED_AUXILIARY' };
    throw error;
  }
  const { data, transferSyntax, part10, damagedPayload } = parsed;
  const metaClass = part10 ? strictUid(data, 'x00020002') : null;
  const metaSop = part10 ? strictUid(data, 'x00020003') : null;
  if (metaClass === DICOMDIR_CLASS) {
    if (
      !data.elements.x00041130 ||
      !data.elements.x00041220 ||
      data.elements.x00041220.vr !== 'SQ' ||
      data.elements.x7fe00010 ||
      data.elements.x0020000d ||
      data.elements.x0020000e ||
      data.elements.x00080018 ||
      data.elements.x00080016
    )
      throw new StrictImportError('UNIDENTIFIABLE_DICOM');
    return { kind: 'EXCLUDED_DICOMDIR', reason: 'VERIFIED_DICOMDIR' };
  }
  const studyInstanceUid = strictUid(data, 'x0020000d') as string;
  const seriesInstanceUid = strictUid(data, 'x0020000e') as string;
  const sopInstanceUid = strictUid(data, 'x00080018') as string;
  const sopClassUid = strictUid(data, 'x00080016') as string;
  if (part10 && (metaClass !== sopClassUid || metaSop !== sopInstanceUid))
    throw new StrictImportError('FILE_META_IDENTITY_CONFLICT');
  // A valid UID alone does not make an unsupported clinical object an image.
  if (!KNOWN_IMAGE_CLASSES.has(sopClassUid))
    throw new StrictImportError('UNSUPPORTED_DICOM_OBJECT');
  const patient = patientEvidence(data);
  const reason = damagedPayload
    ? 'PIXEL_DATA_INCOMPLETE'
    : !part10
    ? 'UNSUPPORTED_RAW_DATASET'
    : nativeUsability(data, transferSyntax, sopClassUid);
  return {
    kind: 'IMAGE',
    instance: {
      studyInstanceUid,
      seriesInstanceUid,
      sopInstanceUid,
      fileSha256: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.length,
      classification: reason ? 'TRACKABLE_BROKEN' : 'USABLE',
      filePath,
      fileId,
    },
    patient,
    ...(reason ? { reason } : {}),
  };
};

/** One Buffer at a time, from one opened regular file; never retain the bytes. */
export const readStableFile = async (
  filePath: string,
  expectedFileId?: string,
  maxBytes = archiveLimits.maxEntryBytes,
  origin: 'STAGED' | 'EXISTING' = 'EXISTING'
) => {
  const beforePath = await realpath(filePath);
  const handle = await open(beforePath, constants.O_RDONLY);
  try {
    const before = await handle.stat({ bigint: true });
    const fileId = `${before.dev}:${before.ino}`;
    if (
      !before.isFile() ||
      before.size < 1n ||
      before.size > BigInt(maxBytes) ||
      (expectedFileId && expectedFileId !== fileId)
    )
      throw new StrictImportError(
        origin === 'STAGED'
          ? 'INVALID_STAGED_FILE'
          : 'EXISTING_FILE_UNVERIFIABLE',
        origin === 'STAGED' ? 'REJECTED' : 'READINESS_REQUIRED'
      );
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const afterPath = await realpath(filePath);
    const pathStat = await stat(afterPath, { bigint: true });
    if (
      beforePath !== afterPath ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      BigInt(bytes.length) !== before.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      pathStat.dev !== after.dev ||
      pathStat.ino !== after.ino
    )
      throw new StrictImportError(
        'FILE_CHANGED_DURING_VERIFICATION',
        'RETRYABLE'
      );
    return { bytes, fileId };
  } finally {
    await handle.close();
  }
};

/** Archive provenance can be streamed without retaining compressed bytes. */
export const hashStableFile = async (
  filePath: string,
  maxBytes = archiveLimits.maxUploadBytes
) => {
  const beforePath = await realpath(filePath);
  const parentBefore = await stat(path.dirname(beforePath), { bigint: true });
  const handle = await open(beforePath, constants.O_RDONLY);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(maxBytes))
      throw new StrictImportError('UNSAFE_OR_OVERSIZED_FILE', 'RETRYABLE');
    const hash = createHash('sha256');
    let length = 0;
    for await (const part of handle.createReadStream({ autoClose: false })) {
      hash.update(part);
      length += part.length;
    }
    const after = await handle.stat({ bigint: true });
    const afterPath = await realpath(filePath);
    const pathStat = await stat(afterPath, { bigint: true });
    const parentAfter = await stat(path.dirname(afterPath), { bigint: true });
    if (
      beforePath !== afterPath ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      BigInt(length) !== before.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      pathStat.dev !== after.dev ||
      pathStat.ino !== after.ino ||
      parentBefore.dev !== parentAfter.dev ||
      parentBefore.ino !== parentAfter.ino ||
      parentBefore.ctimeNs !== parentAfter.ctimeNs ||
      parentBefore.mtimeNs !== parentAfter.mtimeNs
    )
      throw new StrictImportError(
        'FILE_CHANGED_DURING_VERIFICATION',
        'RETRYABLE'
      );
    return {
      sha256: hash.digest('hex'),
      byteLength: length,
      fileId: `${before.dev}:${before.ino}`,
      mtimeNs: String(after.mtimeNs),
      ctimeNs: String(after.ctimeNs),
      parentCtimeNs: String(parentAfter.ctimeNs),
      parentMtimeNs: String(parentAfter.mtimeNs),
    };
  } finally {
    await handle.close();
  }
};

export const classifyStrictFile = async (
  filePath: string,
  extractedRoot: string
) => {
  try {
    const [root, target] = await Promise.all([
      realpath(extractedRoot),
      realpath(filePath),
    ]);
    if (!insideRoot(root, target))
      throw new StrictImportError('UNSAFE_STAGED_FILE', 'RETRYABLE');
    const { bytes, fileId } = await readStableFile(
      filePath,
      undefined,
      archiveLimits.maxEntryBytes,
      'STAGED'
    );
    return classifyStrictBytes(bytes, filePath, fileId);
  } catch (error) {
    if (error instanceof StrictImportError) throw error;
    throw new StrictImportError('STAGED_FILE_UNAVAILABLE', 'RETRYABLE');
  }
};

/** Existing source must first pass lexical and real-path upload-root checks. */
export const insideRoot = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
};
