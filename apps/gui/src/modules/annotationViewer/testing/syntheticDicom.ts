/**
 * Issue #81, tests only: minimal synthetic DICOM files (no patient data, the
 * test UID root of `docs/issue-80/verify/make-dicom.mjs`). Explicit VR
 * Little Endian, 16-bit, single frame unless asked otherwise.
 */
export const CT_CLASS = '1.2.840.10008.5.1.4.1.1.2';
export const UID_ROOT = '1.2.826.0.1.3680043.10.9999.81.50';

export interface SyntheticSlice {
  index: number;
  rows?: number;
  columns?: number;
  /** Pixel Spacing (DS); null omits it. */
  spacing?: string | null;
  /** Changes the pixel bytes only: another file version of the same instance. */
  pixel?: number;
  root?: string;
}

export const sopUidOf = (index: number, root = UID_ROOT) => `${root}.3.${index + 1}`;

const LONG_VR = new Set(['OB', 'OW']);

export const syntheticDicom = ({
  index,
  rows = 32,
  columns = 32,
  spacing = '0.5\\0.5',
  pixel = 0,
  root = UID_ROOT,
}: SyntheticSlice): ArrayBuffer => {
  const bytes: number[] = [];
  const u16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const u32 = (v: number) => [...u16(v & 0xffff), ...u16(Math.floor(v / 65536))];
  const text = (value: string, pad: number) => {
    const out = Array.from(value, (c) => c.charCodeAt(0));
    if (out.length % 2) out.push(pad);
    return out;
  };
  const element = (group: number, elem: number, vr: string, value: number[]) => [
    ...u16(group),
    ...u16(elem),
    ...text(vr, 0),
    ...(LONG_VR.has(vr) ? [0, 0, ...u32(value.length)] : u16(value.length)),
    ...value,
  ];
  const str = (group: number, elem: number, vr: string, value: string) =>
    element(group, elem, vr, text(value, vr === 'UI' ? 0 : 0x20));
  const us = (group: number, elem: number, value: number) => element(group, elem, 'US', u16(value));
  const sop = sopUidOf(index, root);
  const meta = [
    ...element(2, 1, 'OB', [0, 1]),
    ...str(2, 2, 'UI', CT_CLASS),
    ...str(2, 3, 'UI', sop),
    ...str(2, 0x10, 'UI', '1.2.840.10008.1.2.1'),
    ...str(2, 0x12, 'UI', `${root}.0`),
  ];
  const pixels: number[] = [];
  for (let i = 0; i < rows * columns; i++) pixels.push(...u16(1000 + ((i + pixel) % 7)));
  bytes.push(
    ...new Array(128).fill(0),
    ...text('DICM', 0),
    ...element(2, 0, 'UL', u32(meta.length)),
    ...meta,
    ...str(8, 8, 'CS', 'ORIGINAL\\PRIMARY\\AXIAL'),
    ...str(8, 0x16, 'UI', CT_CLASS),
    ...str(8, 0x18, 'UI', sop),
    ...str(8, 0x60, 'CS', 'CT'),
    ...str(0x10, 0x10, 'PN', 'SYNTHETIC^PHANTOM'),
    ...str(0x10, 0x20, 'LO', 'SYNTH-0081'),
    ...str(0x20, 0x0d, 'UI', `${root}.1`),
    ...str(0x20, 0x0e, 'UI', `${root}.2`),
    ...str(0x20, 0x13, 'IS', `${index + 1}`),
    ...str(0x20, 0x32, 'DS', `0\\0\\${index * 2.5}`),
    ...str(0x20, 0x37, 'DS', '1\\0\\0\\0\\1\\0'),
    ...us(0x28, 2, 1),
    ...str(0x28, 4, 'CS', 'MONOCHROME2'),
    ...us(0x28, 0x10, rows),
    ...us(0x28, 0x11, columns),
    ...(spacing === null ? [] : str(0x28, 0x30, 'DS', spacing)),
    ...us(0x28, 0x100, 16),
    ...us(0x28, 0x101, 16),
    ...us(0x28, 0x102, 15),
    ...us(0x28, 0x103, 0),
    ...str(0x28, 0x1050, 'DS', '1003'),
    ...str(0x28, 0x1051, 'DS', '10'),
    ...str(0x28, 0x1052, 'DS', '0'),
    ...str(0x28, 0x1053, 'DS', '1'),
    ...element(0x7fe0, 0x10, 'OW', pixels)
  );
  return Uint8Array.from(bytes).buffer;
};
