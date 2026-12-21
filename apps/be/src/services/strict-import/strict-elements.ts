import dicomParser from 'dicom-parser';
import { StrictImportError } from './manifest';

type Element = dicomParser.Element;
const PIXEL = 'x7fe00010';
const IMPLICIT_LE = '1.2.840.10008.1.2';
const EXPLICIT_BE = '1.2.840.10008.1.2.2';
const MAX_TOP_LEVEL_ELEMENTS = 100_000;

const complete = (element: Element, size: number) =>
  Number.isSafeInteger(element.dataOffset) &&
  Number.isSafeInteger(element.length) &&
  element.dataOffset >= 0 &&
  element.length >= 0 &&
  element.length !== 0xffffffff &&
  element.dataOffset <= size &&
  element.length <= size - element.dataOffset;

/** A narrow top-level walk using dicom-parser's own element/sequence reader.
 * Nested referenced UIDs are skipped as one sequence, not treated as peers. */
export const scanTopLevel = (
  bytes: Buffer,
  start: number,
  transferSyntax: string
): { pixel: Element | null; pixelComplete: boolean } => {
  if (start >= bytes.length)
    throw new StrictImportError('UNIDENTIFIABLE_DICOM');
  const parser =
    transferSyntax === EXPLICIT_BE
      ? dicomParser.bigEndianByteArrayParser
      : dicomParser.littleEndianByteArrayParser;
  const stream = new dicomParser.ByteStream(parser, bytes, start);
  const seen = new Set<string>();
  let previous = '';
  let count = 0;
  while (stream.position < bytes.length) {
    if (++count > MAX_TOP_LEVEL_ELEMENTS)
      throw new StrictImportError('UNIDENTIFIABLE_DICOM');
    let element: Element;
    try {
      element =
        transferSyntax === IMPLICIT_LE
          ? dicomParser.readDicomElementImplicit(stream, PIXEL)
          : dicomParser.readDicomElementExplicit(stream, [], PIXEL);
    } catch {
      throw new StrictImportError('UNIDENTIFIABLE_DICOM');
    }
    if (
      seen.has(element.tag) ||
      (previous && previous >= element.tag) ||
      element.tag.startsWith('x0002')
    )
      throw new StrictImportError('AMBIGUOUS_DICOM_ELEMENTS');
    seen.add(element.tag);
    previous = element.tag;
    if (element.tag === PIXEL) {
      const valid = complete(element, bytes.length);
      if (valid && element.dataOffset + element.length !== bytes.length)
        throw new StrictImportError('AMBIGUOUS_DICOM_ELEMENTS');
      return { pixel: element, pixelComplete: valid };
    }
    const nestedSequence =
      element.hadUndefinedLength &&
      Array.isArray(element.items) &&
      stream.position <= bytes.length;
    if (
      (!complete(element, bytes.length) && !nestedSequence) ||
      stream.position > bytes.length
    )
      throw new StrictImportError('UNIDENTIFIABLE_DICOM');
  }
  return { pixel: null, pixelComplete: false };
};

/** File Meta is explicit little endian and is walked before parseDicom can
 * invoke its implicit unbounded deflate path. */
export const inspectPart10Meta = (bytes: Buffer) => {
  const stream = new dicomParser.ByteStream(
    dicomParser.littleEndianByteArrayParser,
    bytes,
    132
  );
  const seen = new Set<string>();
  let previous = '';
  while (
    stream.position + 4 <= bytes.length &&
    bytes.readUInt16LE(stream.position) === 2
  ) {
    let element: Element;
    try {
      element = dicomParser.readDicomElementExplicit(stream, []);
    } catch {
      throw new StrictImportError('INVALID_FILE_META');
    }
    if (
      seen.has(element.tag) ||
      (previous && previous >= element.tag) ||
      !complete(element, bytes.length) ||
      stream.position > bytes.length
    )
      throw new StrictImportError('INVALID_FILE_META');
    seen.add(element.tag);
    previous = element.tag;
  }
  if (
    !seen.has('x00020002') ||
    !seen.has('x00020003') ||
    !seen.has('x00020010') ||
    stream.position + 8 > bytes.length
  )
    throw new StrictImportError('INVALID_FILE_META');
  let header: dicomParser.DataSet & { position: number };
  try {
    header = dicomParser.readPart10Header(bytes) as dicomParser.DataSet & {
      position: number;
    };
  } catch {
    throw new StrictImportError('INVALID_FILE_META');
  }
  if (header.position !== stream.position)
    throw new StrictImportError('INVALID_FILE_META');
  return header;
};

export const elementComplete = complete;
