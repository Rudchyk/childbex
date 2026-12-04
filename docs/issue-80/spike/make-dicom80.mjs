// Synthetic CT series for Issue #80 (no patient data): explicit VR LE,
// 256 x 256, each slice barcoded with its index (9 bits at y 8..20).
// Calibration tags are set per slice from a JSON spec.
// Usage: node make-dicom80.mjs <outDir> '<json spec>'
//   spec: { root: '…80.N', slices: [ { instance?: number|null, ps?, imager?, nominal?, aspect?, z? } ] }
//   instance: null omits Instance Number; a repeated number duplicates it.
//   ps/imager/nominal/aspect: the raw DS/IS string ('0.8\\0.5'), omitted when absent.
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const [out, specJson] = process.argv.slice(2);
const spec = JSON.parse(specJson);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const ROWS = 256;
const COLS = 256;
const ROOT = `1.2.826.0.1.3680043.10.9999.${spec.root ?? '80.1'}`;
const CT = '1.2.840.10008.5.1.4.1.1.2';
const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const BITS = 9;
const block = (bit) => ({ x0: 16 + bit * 24, x1: 16 + bit * 24 + 16, y0: 8, y1: 20 });

const pad = (buf, padByte) => (buf.length % 2 ? Buffer.concat([buf, Buffer.from([padByte])]) : buf);
const str = (s, vr) => pad(Buffer.from(s, 'latin1'), vr === 'UI' ? 0 : 0x20);
const us = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const ul = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const LONG_VR = new Set(['OB', 'OW', 'OF', 'SQ', 'UT', 'UN']);
const element = (group, elem, vr, value) => {
  const head = Buffer.alloc(LONG_VR.has(vr) ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(elem, 2);
  head.write(vr, 4, 'latin1');
  if (LONG_VR.has(vr)) head.writeUInt32LE(value.length, 8);
  else head.writeUInt16LE(value.length, 6);
  return Buffer.concat([head, value]);
};
const text = (g, e, vr, s) => element(g, e, vr, str(s, vr));

spec.slices.forEach((s, index) => {
  const sop = `${ROOT}.3.${index + 1}`;
  const meta = Buffer.concat([
    element(0x0002, 0x0001, 'OB', Buffer.from([0, 1])),
    text(0x0002, 0x0002, 'UI', CT),
    text(0x0002, 0x0003, 'UI', sop),
    text(0x0002, 0x0010, 'UI', EXPLICIT_LE),
    text(0x0002, 0x0012, 'UI', `${ROOT}.0`),
  ]);
  const pixels = Buffer.alloc(ROWS * COLS * 2);
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      let hu = x % 32 === 0 || y % 32 === 0 ? 400 : -100;
      if (Math.hypot(x - 128, y - 140) < 12 + index * 6) hu = 60;
      for (let bit = 0; bit < BITS; bit++) {
        const b = block(bit);
        if (x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1) hu = ((index + 1) >> bit) & 1 ? 1000 : -1000;
      }
      pixels.writeUInt16LE(hu + 1024, (y * COLS + x) * 2);
    }
  }
  const instance = s.instance === undefined ? index + 1 : s.instance;
  const data = Buffer.concat([
    text(0x0008, 0x0016, 'UI', CT),
    text(0x0008, 0x0018, 'UI', sop),
    text(0x0008, 0x0060, 'CS', 'CT'),
    text(0x0010, 0x0010, 'PN', 'SYNTHETIC^PHANTOM'),
    text(0x0010, 0x0020, 'LO', 'SYNTH-0080'),
    ...(s.imager !== undefined ? [text(0x0018, 0x1164, 'DS', s.imager)] : []),
    ...(s.nominal !== undefined ? [text(0x0018, 0x2010, 'DS', s.nominal)] : []),
    text(0x0020, 0x000d, 'UI', `${ROOT}.1`),
    text(0x0020, 0x000e, 'UI', `${ROOT}.2`),
    ...(instance !== null ? [text(0x0020, 0x0013, 'IS', `${instance}`)] : []),
    text(0x0020, 0x0032, 'DS', `0\\0\\${s.z ?? index * 2.5}`),
    text(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
    element(0x0028, 0x0002, 'US', us(1)),
    text(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
    element(0x0028, 0x0010, 'US', us(ROWS)),
    element(0x0028, 0x0011, 'US', us(COLS)),
    ...(s.ps !== undefined ? [text(0x0028, 0x0030, 'DS', s.ps)] : []),
    ...(s.aspect !== undefined ? [text(0x0028, 0x0034, 'IS', s.aspect)] : []),
    element(0x0028, 0x0100, 'US', us(16)),
    element(0x0028, 0x0101, 'US', us(12)),
    element(0x0028, 0x0102, 'US', us(11)),
    element(0x0028, 0x0103, 'US', us(0)),
    text(0x0028, 0x1050, 'DS', '40'),
    text(0x0028, 0x1051, 'DS', '600'),
    text(0x0028, 0x1052, 'DS', '-1024'),
    text(0x0028, 0x1053, 'DS', '1'),
    element(0x7fe0, 0x0010, 'OW', pixels),
  ]);
  const file = Buffer.concat([
    Buffer.alloc(128),
    Buffer.from('DICM'),
    element(0x0002, 0x0000, 'UL', ul(meta.length)),
    meta,
    data,
  ]);
  writeFileSync(join(out, `s${String(index + 1).padStart(3, '0')}.dcm`), file);
});
console.log(out, spec.slices.length);
