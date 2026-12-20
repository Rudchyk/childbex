import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dicomParser from 'dicom-parser';
import {
  buildTar,
  makeSyntheticDicom,
  makeSyntheticDicomDir,
  SYNTHETIC_SERIES_UID,
  SYNTHETIC_STUDY_UID,
} from '../archive/__fixtures__/synthetic';
import { extractArchive } from '../archive/archive.service';
import {
  buildSeriesManifests,
  canonicalManifestBytes,
  manifestDigest,
  sameManifest,
  type StrictInstance,
} from './manifest';
import {
  checkPatientConsistency,
  classifyStrictBytes,
  strictUid,
} from './strict-dicom';

const vector = {
  schemaVersion: 1 as const,
  studyInstanceUid: '1.2.3',
  seriesInstanceUid: '1.2.3.4',
  instances: [
    {
      sopInstanceUid: '1.2.3.4.5',
      fileSha256: '0'.repeat(64),
      byteLength: 3,
    },
  ],
};

const item = (
  instance: number,
  overrides: Partial<StrictInstance> = {}
): StrictInstance => ({
  studyInstanceUid: SYNTHETIC_STUDY_UID,
  seriesInstanceUid: SYNTHETIC_SERIES_UID,
  sopInstanceUid: `2.25.${instance}`,
  fileSha256: createHash('sha256').update(String(instance)).digest('hex'),
  byteLength: instance + 10,
  classification: 'USABLE',
  filePath: `/private/${instance}`,
  fileId: `1:${instance}`,
  ...overrides,
});

describe('strict canonical manifest', () => {
  it('matches the independently supplied UTF-8 golden vector', () => {
    const expected =
      '{"schemaVersion":1,"studyInstanceUid":"1.2.3","seriesInstanceUid":"1.2.3.4","instances":[{"sopInstanceUid":"1.2.3.4.5","fileSha256":"' +
      '0'.repeat(64) +
      '","byteLength":"3"}]}';
    expect(canonicalManifestBytes(vector).toString('utf8')).toBe(expected);
    expect(
      createHash('sha256').update(Buffer.from(expected, 'utf8')).digest('hex')
    ).toBe('27518b0c37001f1ca7bed8e6650cb7e9a740911ad81f81fa6c182c7b766db0ec');
    expect(manifestDigest(vector)).toBe(
      '27518b0c37001f1ca7bed8e6650cb7e9a740911ad81f81fa6c182c7b766db0ec'
    );
  });

  it('sorts by UID and ignores file names, archive order, and duplicate packaging', () => {
    const first = buildSeriesManifests([item(2), item(1)]);
    const second = buildSeriesManifests([
      item(1, { filePath: 'C:\\other\\slice.dcm' }),
      item(2),
    ]);
    expect(first[0].manifestSha256).toBe(second[0].manifestSha256);
    expect(
      first[0].manifest.instances.map((entry) => entry.sopInstanceUid)
    ).toEqual(['2.25.1', '2.25.2']);
    expect(sameManifest(first[0].manifest, second[0].manifest)).toBe(true);
    expect(
      buildSeriesManifests([item(1), item(1, { filePath: 'other' })])[0]
        .duplicateCount
    ).toBe(1);
  });

  it('rejects conflicting duplicates and broken-only series', () => {
    expect(() =>
      buildSeriesManifests([item(1), item(1, { fileSha256: 'f'.repeat(64) })])
    ).toThrow('SOP_CONTENT_CONFLICT');
    expect(() =>
      buildSeriesManifests([item(1), item(1, { seriesInstanceUid: '2.25.99' })])
    ).toThrow('SOP_HIERARCHY_CONFLICT');
    expect(() =>
      buildSeriesManifests([item(1, { classification: 'TRACKABLE_BROKEN' })])
    ).toThrow('BROKEN_ONLY_SERIES');
    expect(
      buildSeriesManifests([
        item(1),
        item(2, { classification: 'TRACKABLE_BROKEN' }),
      ])[0].manifest.instances
    ).toHaveLength(2);
  });

  it('requires exact complete equality for both subsets and supersets', () => {
    const one = buildSeriesManifests([item(1)])[0].manifest;
    const two = buildSeriesManifests([item(1), item(2)])[0].manifest;
    expect(sameManifest(one, two)).toBe(false);
    expect(sameManifest(two, one)).toBe(false);
  });
});

describe('strict DICOM candidate classification', () => {
  const parse = (bytes: Buffer) =>
    classifyStrictBytes(bytes, '/private/synthetic', '1:2');

  it('accepts a supported native single-frame CT and binds the actual bytes', () => {
    const bytes = makeSyntheticDicom();
    const result = parse(bytes);
    expect(result.kind).toBe('IMAGE');
    if (result.kind !== 'IMAGE') return;
    expect(result.instance.classification).toBe('USABLE');
    expect(result.instance.fileSha256).toBe(
      createHash('sha256').update(bytes).digest('hex')
    );
  });

  it('keeps damaged or unsupported images trackable and rejects non-image clinical objects', () => {
    const missing = parse(makeSyntheticDicom({ pixelDataBytes: 0 }));
    expect(missing.kind).toBe('IMAGE');
    if (missing.kind === 'IMAGE')
      expect(missing.instance.classification).toBe('TRACKABLE_BROKEN');
    const compressed = parse(
      makeSyntheticDicom({
        transferSyntaxUid: '1.2.840.10008.1.2.4.70',
        encapsulatedPixelData: Buffer.from([1, 2]),
      })
    );
    expect(compressed.kind).toBe('IMAGE');
    if (compressed.kind === 'IMAGE')
      expect(compressed.instance.classification).toBe('TRACKABLE_BROKEN');
    expect(() =>
      parse(
        makeSyntheticDicom({
          attributes: { SOPClassUID: '1.2.840.10008.5.1.4.1.1.88.11' },
        })
      )
    ).toThrow('UNSUPPORTED_DICOM_OBJECT');
    const multi = parse(
      makeSyntheticDicom({ attributes: { NumberOfFrames: '3' } })
    );
    expect(multi.kind).toBe('IMAGE');
    if (multi.kind === 'IMAGE')
      expect(multi.instance.classification).toBe('TRACKABLE_BROKEN');
  });

  it('verifies DICOMDIR by object identity and rejects conflicting file meta', () => {
    expect(parse(makeSyntheticDicomDir())).toMatchObject({
      kind: 'EXCLUDED_DICOMDIR',
    });
    expect(() =>
      parse(makeSyntheticDicom({ mediaStorageSopInstanceUid: '2.25.9999' }))
    ).toThrow('FILE_META_IDENTITY_CONFLICT');
    expect(() =>
      parse(makeSyntheticDicom({ mediaStorageSopClassUid: '2.25.9999' }))
    ).toThrow('FILE_META_IDENTITY_CONFLICT');
  });

  it('strict extraction retains an image named DICOMDIR while legacy filtering remains', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'childbex-strict-enum-'));
    try {
      const archive = path.join(dir, 'synthetic.tar');
      await writeFile(
        archive,
        await buildTar([{ name: 'DICOMDIR', data: makeSyntheticDicom() }])
      );
      const strict = await extractArchive(
        archive,
        'synthetic.tar',
        path.join(dir, 'strict'),
        undefined,
        true
      );
      const legacy = await extractArchive(
        archive,
        'synthetic.tar',
        path.join(dir, 'legacy')
      );
      expect(strict.files).toHaveLength(1);
      expect(legacy.files).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects ambiguous input and permits positively identified auxiliary bytes', () => {
    expect(parse(Buffer.from('%PDF-1.7\n'))).toMatchObject({
      kind: 'NON_DICOM',
    });
    expect(() => parse(Buffer.from([1, 2, 3, 4, 5]))).toThrow(
      'UNIDENTIFIABLE_DICOM'
    );
    expect(() =>
      parse(makeSyntheticDicom({ attributes: { StudyInstanceUID: null } }))
    ).toThrow('INVALID_UID');
  });

  it('rejects malformed UI encodings without normalization', () => {
    const valid = dicomParser.parseDicom(makeSyntheticDicom());
    expect(strictUid(valid, 'x0020000d')).toBe(SYNTHETIC_STUDY_UID);
    const element = valid.elements.x0020000d;
    const truncated = Object.assign(
      Object.create(Object.getPrototypeOf(valid)),
      valid,
      {
        byteArray: valid.byteArray.subarray(
          0,
          element.dataOffset + element.length - 1
        ),
      }
    ) as typeof valid;
    expect(() => strictUid(truncated, 'x0020000d')).toThrow('INVALID_UID');
    for (const value of ['1.02', ' 1.2', '1.2\\1.3', '1..2', '1.2\0\0']) {
      const data = dicomParser.parseDicom(
        makeSyntheticDicom({ attributes: { StudyInstanceUID: value } })
      );
      expect(() => strictUid(data, 'x0020000d')).toThrow('INVALID_UID');
    }
  });

  it('applies the approved patient metadata policy without disclosing values', () => {
    const result = parse(
      makeSyntheticDicom({
        attributes: {
          PatientID: 'SYNTHETIC-1',
          IssuerOfPatientID: 'SYNTHETIC-HOSPITAL',
          PatientBirthDate: '20000101',
        },
      })
    );
    expect(result.kind).toBe('IMAGE');
    if (result.kind !== 'IMAGE') return;
    expect(
      checkPatientConsistency([
        result.patient,
        { ...result.patient, patientName: 'DIFFERENT' },
      ])
    ).toMatchObject({ differingNames: false });
    expect(() =>
      checkPatientConsistency([
        result.patient,
        { ...result.patient, patientId: 'OTHER' },
      ])
    ).toThrow('PATIENT_METADATA_CONFLICT');
    expect(() =>
      checkPatientConsistency([
        result.patient,
        { ...result.patient, issuer: 'OTHER' },
      ])
    ).toThrow('PATIENT_METADATA_CONFLICT');
    expect(() =>
      checkPatientConsistency([
        result.patient,
        { ...result.patient, birthDate: '20010101' },
      ])
    ).toThrow('PATIENT_METADATA_CONFLICT');
    expect(
      checkPatientConsistency([
        result.patient,
        { ...result.patient, issuer: null, patientId: null },
      ])
    ).toMatchObject({ missingPatientId: 1 });
  });
});
