import { createHash } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dicomParser from 'dicom-parser';
import {
  buildTar,
  buildZip,
  makeSyntheticDicom,
  makeSyntheticDicomDir,
  syntheticExplicitElement,
} from '../archive/__fixtures__/synthetic';
import { extractArchive } from '../archive/archive.service';
import {
  buildSeriesManifests,
  canonicalManifestBytes,
  manifestDigest,
} from './manifest';
import {
  classifyStrictBytes,
  classifyStrictFile,
  hashStableFile,
} from './strict-dicom';

const IMPLICIT = '1.2.840.10008.1.2';
const DEFLATED = '1.2.840.10008.1.2.1.99';
const JPEG = '1.2.840.10008.1.2.4.50';
const compressed = (
  attributes: NonNullable<
    Parameters<typeof makeSyntheticDicom>[0]
  >['attributes'] = {}
) =>
  makeSyntheticDicom({
    transferSyntaxUid: JPEG,
    encapsulatedPixelData: Buffer.from([1, 2]),
    attributes,
  });
const parse = (bytes: Buffer) =>
  classifyStrictBytes(bytes, '/private/synthetic', '1:2');
const image = (bytes: Buffer) => {
  const result = parse(bytes);
  if (result.kind !== 'IMAGE') throw new Error('Expected synthetic image');
  return result;
};
const insertDuplicate = (bytes: Buffer, tag: string) => {
  const data = dicomParser.parseDicom(bytes);
  const element = data.elements[tag];
  const start =
    element.dataOffset -
    (['OW', 'SQ', 'OB'].includes(element.vr ?? '') ? 12 : 8);
  const end = element.dataOffset + element.length;
  return Buffer.concat([
    bytes.subarray(0, end),
    bytes.subarray(start, end),
    bytes.subarray(end),
  ]);
};

describe('D.5 strict DICOM byte and identity regressions', () => {
  it('scans past encapsulated Pixel Data and accepts only valid trailing padding', () => {
    expect(image(compressed()).instance.classification).toBe(
      'TRACKABLE_BROKEN'
    );
    const padding = syntheticExplicitElement(
      0xfffc,
      0xfffc,
      'OB',
      Buffer.alloc(2)
    );
    expect(
      image(Buffer.concat([compressed(), padding])).instance.classification
    ).toBe('TRACKABLE_BROKEN');
    expect(
      image(Buffer.concat([makeSyntheticDicom(), padding])).instance
        .classification
    ).toBe('USABLE');
    const populatedBot = Buffer.from(compressed());
    const botOffset = populatedBot.indexOf(
      Buffer.from([0xfe, 0xff, 0x00, 0xe0])
    );
    const populated = Buffer.concat([
      populatedBot.subarray(0, botOffset + 8),
      Buffer.alloc(4),
      populatedBot.subarray(botOffset + 8),
    ]);
    populated.writeUInt32LE(4, botOffset + 4);
    expect(image(populated).instance.classification).toBe('TRACKABLE_BROKEN');
    for (const [group, tag, vr, value] of [
      [0x0010, 0x0020, 'LO', 'A'],
      [0x0008, 0x0018, 'UI', '2.25.123'],
      [0x0020, 0x000e, 'UI', '2.25.456'],
      [0x0020, 0x000d, 'UI', '2.25.789'],
    ] as const) {
      expect(() =>
        parse(
          Buffer.concat([
            compressed(),
            syntheticExplicitElement(group, tag, vr, value),
          ])
        )
      ).toThrow('AMBIGUOUS_DICOM_ELEMENTS');
    }
    const malformed = Buffer.from(compressed());
    // The first fragment's declared length exceeds the remaining Dataset.
    const itemOffset = malformed.indexOf(Buffer.from([0xfe, 0xff, 0x00, 0xe0]));
    malformed.writeUInt32LE(0xffffffff, itemOffset + 4);
    expect(() => parse(malformed)).toThrow('UNIDENTIFIABLE_DICOM');
    expect(() =>
      parse(Buffer.concat([compressed(), padding, padding]))
    ).toThrow();
  });

  it('accepts ASCII identifiers under recognized single-byte charsets', () => {
    const evidence = image(
      makeSyntheticDicom({
        attributes: {
          SpecificCharacterSet: 'ISO_IR 144',
          PatientID: '12345',
          IssuerOfPatientID: 'HOSP',
          PatientName: 'SYNT^NAME',
        },
      })
    ).patient;
    expect(evidence).toMatchObject({ patientId: '12345', issuer: 'HOSP' });
    expect(
      image(
        makeSyntheticDicom({
          attributes: { SpecificCharacterSet: 'ISO_IR 144', PatientID: '' },
        })
      ).patient.patientId
    ).toBeNull();
    expect(() =>
      parse(
        makeSyntheticDicom({
          attributes: {
            SpecificCharacterSet: 'ISO_IR 144',
            PatientID: '\u00c0',
          },
        })
      )
    ).toThrow('MALFORMED_PATIENT_METADATA');
    expect(() =>
      parse(
        makeSyntheticDicom({
          attributes: { SpecificCharacterSet: 'ISO_IR 13', PatientID: '12345' },
        })
      )
    ).toThrow('MALFORMED_PATIENT_METADATA');
    const pn = image(
      makeSyntheticDicom({
        attributes: {
          SpecificCharacterSet: 'ISO_IR 144',
          PatientID: '12345',
          PatientName: '\u00c0^NAME',
        },
      })
    ).patient;
    expect(pn.patientNameUnverifiable).toBe(true);
    expect(pn.patientId).toBe('12345');
  });
  it('requires actual complete Pixel Data in explicit and implicit Part 10 CT', () => {
    expect(image(makeSyntheticDicom()).instance.classification).toBe('USABLE');
    const implicit = makeSyntheticDicom({
      transferSyntaxUid: IMPLICIT,
      rows: 512,
      cols: 512,
    });
    expect(image(implicit).instance.classification).toBe('USABLE');
    for (const removed of [1, 262144, 524288]) {
      const damaged = image(implicit.subarray(0, implicit.length - removed));
      expect(damaged.instance.classification).toBe('TRACKABLE_BROKEN');
      expect(() => buildSeriesManifests([damaged.instance])).toThrow(
        'BROKEN_ONLY_SERIES'
      );
      expect(
        buildSeriesManifests([
          image(
            makeSyntheticDicom({ transferSyntaxUid: IMPLICIT, instance: 2 })
          ).instance,
          damaged.instance,
        ])[0].manifest.instances
      ).toHaveLength(2);
    }
  });

  it('requires the exact complete native payload length and viewer pixel constraints', () => {
    const original = makeSyntheticDicom();
    const length = dicomParser.parseDicom(original).elements.x7fe00010;
    const excess = Buffer.concat([original, Buffer.alloc(2)]);
    excess.writeUInt32LE(length.length + 2, length.dataOffset - 4);
    expect(image(excess).instance.classification).toBe('TRACKABLE_BROKEN');
    expect(
      image(makeSyntheticDicom({ ushorts: { BitsAllocated: 8 } })).instance
        .classification
    ).toBe('TRACKABLE_BROKEN');
    expect(
      image(
        makeSyntheticDicom({
          attributes: { PhotometricInterpretation: 'MONOCHROME1' },
        })
      ).instance.classification
    ).toBe('TRACKABLE_BROKEN');
  });

  it('rejects truncated identity, geometry and repeated top-level tags', () => {
    const original = makeSyntheticDicom();
    for (const tag of [
      'x00020003',
      'x00080016',
      'x00080018',
      'x0020000d',
      'x0020000e',
    ])
      expect(() => parse(insertDuplicate(original, tag))).toThrow();
    const brokenIdentity = Buffer.from(original);
    const study = dicomParser.parseDicom(original).elements.x0020000d;
    brokenIdentity.writeUInt16LE(0xffff, study.dataOffset - 2);
    expect(() => parse(brokenIdentity)).toThrow();
    const brokenGeometry = Buffer.from(original);
    const orientation = dicomParser.parseDicom(original).elements.x00200037;
    brokenGeometry.writeUInt16LE(0xffff, orientation.dataOffset - 2);
    expect(() => parse(brokenGeometry)).toThrow();
    const later = insertDuplicate(original, 'x0020000d');
    expect(() => parse(later)).toThrow('AMBIGUOUS_DICOM_ELEMENTS');
    const copiedStudy = original.subarray(
      study.dataOffset - 8,
      study.dataOffset + study.length
    );
    expect(() => parse(Buffer.concat([original, copiedStudy]))).toThrow(
      'AMBIGUOUS_DICOM_ELEMENTS'
    );
  });

  it('does not mistake a nested referenced UID for a duplicate top-level UID', () => {
    const original = makeSyntheticDicom();
    const uid = Buffer.from('2.25.99\0', 'ascii');
    const nested = Buffer.concat([
      Buffer.from([0x08, 0x00, 0x18, 0x00, 0x55, 0x49, uid.length, 0]),
      uid,
    ]);
    const item = Buffer.alloc(8);
    item.writeUInt16LE(0xfffe, 0);
    item.writeUInt16LE(0xe000, 2);
    item.writeUInt32LE(nested.length, 4);
    const value = Buffer.concat([item, nested]);
    const sequence = Buffer.alloc(12);
    sequence.writeUInt16LE(0x0008, 0);
    sequence.writeUInt16LE(0x2112, 2);
    sequence.write('SQ', 4, 'ascii');
    sequence.writeUInt32LE(value.length, 8);
    const next =
      dicomParser.parseDicom(original).elements.x00180050.dataOffset - 8;
    expect(
      image(
        Buffer.concat([
          original.subarray(0, next),
          sequence,
          value,
          original.subarray(next),
        ])
      ).instance.classification
    ).toBe('USABLE');
  });

  it('rejects deflated syntax before invoking the parser inflation path', () => {
    const spy = jest.spyOn(dicomParser, 'parseDicom');
    try {
      expect(() =>
        parse(makeSyntheticDicom({ transferSyntaxUid: DEFLATED }))
      ).toThrow('DEFLATED_TRANSFER_SYNTAX_UNSUPPORTED');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    '1.2.840.10008.5.1.4.1.1.2.1',
    '1.2.840.10008.5.1.4.1.1.4',
    '1.2.840.10008.5.1.4.1.1.1',
    '1.2.840.10008.5.1.4.1.1.7',
  ])('keeps known unsupported image class %s trackable', (sopClass) => {
    const unsupported = image(
      makeSyntheticDicom({ attributes: { SOPClassUID: sopClass } })
    );
    expect(unsupported.instance.classification).toBe('TRACKABLE_BROKEN');
    expect(() => buildSeriesManifests([unsupported.instance])).toThrow(
      'BROKEN_ONLY_SERIES'
    );
    expect(
      buildSeriesManifests([
        image(makeSyntheticDicom({ instance: 2 })).instance,
        unsupported.instance,
      ])[0].manifest.instances
    ).toHaveLength(2);
  });

  it('keeps unsupported non-image objects rejected', () => {
    for (const sopClass of [
      '1.2.840.10008.5.1.4.1.1.88.11',
      '1.2.840.10008.5.1.4.1.1.66.4',
      '1.2.840.10008.5.1.4.1.1.11.1',
      '2.25.987654',
    ])
      expect(() =>
        parse(makeSyntheticDicom({ attributes: { SOPClassUID: sopClass } }))
      ).toThrow('UNSUPPORTED_DICOM_OBJECT');
  });

  it.each([
    { ImageOrientationPatient: '0\\0\\0\\0\\0\\0' },
    { ImageOrientationPatient: '1\\0\\0\\1\\0\\0' },
    { ImageOrientationPatient: '\\0\\0\\0\\1\\0' },
    { PixelSpacing: '0\\0.5' },
    { PixelSpacing: '0.5\\0' },
  ])('does not mark invalid geometry usable: %j', (attributes) => {
    expect(
      image(makeSyntheticDicom({ attributes })).instance.classification
    ).toBe('TRACKABLE_BROKEN');
  });

  it('keeps raw datasets and encapsulated native payloads outside USABLE', () => {
    expect(
      image(makeSyntheticDicom({ part10: false })).instance.classification
    ).toBe('TRACKABLE_BROKEN');
    expect(
      image(
        makeSyntheticDicom({
          transferSyntaxUid: IMPLICIT,
          encapsulatedPixelData: Buffer.from([1, 2]),
        })
      ).instance.classification
    ).toBe('TRACKABLE_BROKEN');
    expect(
      image(makeSyntheticDicom({ pixelDataVr: 'OB' })).instance.classification
    ).toBe('TRACKABLE_BROKEN');
    expect(
      image(makeSyntheticDicom({ transferSyntaxUid: '1.2.840.10008.1.2.4.50' }))
        .instance.classification
    ).toBe('TRACKABLE_BROKEN');
  });

  it('keeps an exact-length encapsulated OW native CT outside USABLE', () => {
    const bytes = makeSyntheticDicom({
      transferSyntaxUid: '1.2.840.10008.1.2.1',
      rows: 4,
      cols: 4,
      pixelDataVr: 'OW',
      encapsulatedPixelData: Buffer.alloc(8),
    });
    const offset = dicomParser.parseDicom(bytes).elements.x7fe00010.dataOffset;
    bytes.write('OW', offset - 8, 'ascii');
    expect(bytes.readUInt32LE(offset - 4)).toBe(0xffffffff);
    const pixel = dicomParser.parseDicom(bytes).elements.x7fe00010;
    expect(pixel.vr).toBe('OW');
    expect(pixel.encapsulatedPixelData).toBe(true);
    expect(pixel.length).toBe(4 * 4 * 2);
    const candidate = image(bytes);
    expect(candidate.instance.classification).toBe('TRACKABLE_BROKEN');
    expect(candidate.reason).toBe('UNSUPPORTED_REPRESENTATION');
  });

  it('rejects a raw dataset when both parser interpretations appear valid', () => {
    const part10 = makeSyntheticDicom();
    const header = dicomParser.readPart10Header(
      part10
    ) as dicomParser.DataSet & {
      position: number;
    };
    const raw = part10.subarray(header.position);
    const parsed = dicomParser.parseDicom(part10);
    const parseSpy = jest
      .spyOn(dicomParser, 'parseDicom')
      .mockReturnValue(parsed);
    const implicitSpy = jest
      .spyOn(dicomParser, 'readDicomElementImplicit')
      .mockImplementation((stream, untilTag) =>
        dicomParser.readDicomElementExplicit(stream, [], untilTag)
      );
    try {
      expect(() => parse(raw)).toThrow('UNIDENTIFIABLE_DICOM');
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(implicitSpy).toHaveBeenCalled();
    } finally {
      implicitSpy.mockRestore();
      parseSpy.mockRestore();
    }
  });

  it('accepts a near-unit orthogonal plane within the viewer policy tolerance', () => {
    expect(
      image(
        makeSyntheticDicom({
          attributes: {
            ImageOrientationPatient: '0.9999\\0\\0\\0\\0.9999\\0',
          },
        })
      ).instance.classification
    ).toBe('USABLE');
  });

  it('treats Patient Name decoding as diagnostic only while preserving identity rules', () => {
    const unsupportedName = image(
      makeSyntheticDicom({
        attributes: {
          SpecificCharacterSet: 'ISO_IR 144',
          PatientName: 'CYRILLIC',
        },
      })
    );
    expect(unsupportedName.patient.patientNameUnverifiable).toBe(false);
    expect(unsupportedName.instance.classification).toBe('USABLE');
    const cyrillicName = makeSyntheticDicom({
      attributes: {
        SpecificCharacterSet: 'ISO_IR 144',
        PatientName: 'ABCDEF',
      },
    });
    const nameOffset = cyrillicName.indexOf(Buffer.from('ABCDEF'));
    expect(nameOffset).toBeGreaterThan(0);
    Buffer.from([0xd0, 0xb0, 0xd0, 0xb1, 0xd0, 0xb2]).copy(
      cyrillicName,
      nameOffset
    );
    expect(image(cyrillicName).patient.patientNameUnverifiable).toBe(true);
    const malformedCharset = image(
      makeSyntheticDicom({
        attributes: {
          SpecificCharacterSet: 'ÿ',
          PatientName: 'ABC',
        },
      })
    );
    expect(malformedCharset.patient.patientNameUnverifiable).toBe(true);
    expect(malformedCharset.instance.classification).toBe('USABLE');
    const invalidUtf8Name = image(
      makeSyntheticDicom({
        attributes: {
          SpecificCharacterSet: 'ISO_IR 192',
          PatientName: 'ÿ',
        },
      })
    );
    expect(invalidUtf8Name.patient.patientNameUnverifiable).toBe(true);
    expect(
      image(
        makeSyntheticDicom({
          attributes: {
            SpecificCharacterSet: 'ISO_IR 144',
            PatientID: 'SYNTHETIC',
            PatientName: 'CYRILLIC',
          },
        })
      ).patient.patientId
    ).toBe('SYNTHETIC');
    const bom = makeSyntheticDicom({
      attributes: {
        SpecificCharacterSet: 'ISO_IR 192',
        PatientID: 'ABC',
      },
    });
    const index = bom.indexOf(Buffer.from('ABC '));
    expect(index).toBeGreaterThan(0);
    Buffer.from([0xef, 0xbb, 0xbf, 0x41]).copy(bom, index);
    expect(() => parse(bom)).toThrow('MALFORMED_PATIENT_METADATA');
  });

  it('rejects damaged Part 10 markers and false DICOMDIR objects', () => {
    expect(parse(makeSyntheticDicomDir())).toMatchObject({
      kind: 'EXCLUDED_DICOMDIR',
    });
    const falseDir = makeSyntheticDicom({
      mediaStorageSopClassUid: '1.2.840.10008.1.3.10',
    });
    expect(() => parse(falseDir)).toThrow('UNIDENTIFIABLE_DICOM');
    const damaged = Buffer.from(
      makeSyntheticDicom({ mediaStorageSopInstanceUid: '2.25.9999' })
    );
    damaged[128] = 0x58;
    expect(() => parse(damaged)).toThrow('UNIDENTIFIABLE_DICOM');
  });

  it('validates runtime primitives, freezes identity and scales to 50,000 instances', () => {
    const original = image(makeSyntheticDicom()).instance;
    const built = buildSeriesManifests([original]);
    const golden = manifestDigest({
      schemaVersion: 1,
      studyInstanceUid: '1.2.3',
      seriesInstanceUid: '1.2.3.4',
      instances: [
        {
          sopInstanceUid: '1.2.3.4.5',
          fileSha256: '0'.repeat(64),
          byteLength: 3,
        },
      ],
    });
    expect(golden).toBe(
      '27518b0c37001f1ca7bed8e6650cb7e9a740911ad81f81fa6c182c7b766db0ec'
    );
    expect(() =>
      canonicalManifestBytes({
        ...built[0].manifest,
        studyInstanceUid: ['1.2.3'],
      } as never)
    ).toThrow('INVALID_MANIFEST');
    expect(() =>
      buildSeriesManifests([
        { ...original, fileSha256: ['0'.repeat(64)] } as never,
      ])
    ).toThrow('INVALID_INSTANCE_IDENTITY');
    (original as { studyInstanceUid: string }).studyInstanceUid = '2.25.99';
    expect(built[0].manifest.studyInstanceUid).not.toBe('2.25.99');
    expect(Object.isFrozen(built[0].manifest.instances[0])).toBe(true);
    const entries = Array.from({ length: 50_000 }, (_, n) => ({
      ...original,
      sopInstanceUid: `2.25.${n + 1}`,
      fileSha256: createHash('sha256').update(String(n)).digest('hex'),
    }));
    const result = buildSeriesManifests(entries);
    expect(result).toHaveLength(1);
    expect(result[0].manifest.instances).toHaveLength(50_000);
    expect(result[0].manifest.instances[0].sopInstanceUid).toBe('2.25.1');
  });
});

describe('D.5 strict archive inventory', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'childbex-d5-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const extract = async (
    root: string,
    archive: Buffer,
    filename: string,
    strict = true
  ) => {
    const source = path.join(root, 'archive.bin');
    await writeFile(source, archive);
    return extractArchive(
      source,
      filename,
      path.join(root, `out-${filename}`),
      undefined,
      strict
    );
  };

  it.each([
    [
      { name: 'IM1', data: makeSyntheticDicom() },
      { name: 'IM1', data: makeSyntheticDicom({ instance: 2 }) },
    ],
    [
      { name: 'IM1', data: makeSyntheticDicom() },
      { name: 'IM1', data: makeSyntheticDicom({ pixelDataBytes: 2 }) },
    ],
    [
      { name: 'IM1', data: makeSyntheticDicom() },
      { name: 'IM1', data: makeSyntheticDicom() },
    ],
    [
      { name: 'A/IM1', data: makeSyntheticDicom() },
      { name: 'A\\IM1', data: makeSyntheticDicom({ instance: 2 }) },
    ],
    [
      { name: 'A/IM1', data: makeSyntheticDicom() },
      { name: 'a/im1', data: makeSyntheticDicom({ instance: 2 }) },
    ],
  ])('rejects duplicate or colliding ZIP entries', async (...entries) => {
    await expect(
      extract(root, buildZip(entries), 'synthetic.zip')
    ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
  });

  it.each(['x/', 'x\\', '__proto__'])(
    'rejects payload or unsafe ZIP name %s',
    async (name) => {
      await expect(
        extract(
          root,
          buildZip([{ name, data: makeSyntheticDicom() }]),
          'synthetic.zip'
        )
      ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    }
  );

  it('rejects ZIP symlink and TAR dangling hardlink', async () => {
    await expect(
      extract(
        root,
        buildZip([{ name: 'link', data: 'missing', unixMode: 0o120777 }]),
        'synthetic.zip'
      )
    ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    await expect(
      extract(
        root,
        await buildTar([{ name: 'link', type: 'link', linkname: 'missing' }]),
        'synthetic.tar'
      )
    ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
  });

  it.each([0, 3, 7, 19])(
    'rejects ZIP link mode with host byte %i',
    async (hostByte) => {
      await expect(
        extract(
          root,
          buildZip([
            { name: 'link', data: 'target', unixMode: 0o120777, hostByte },
          ]),
          'synthetic.zip'
        )
      ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    }
  );

  it('does not disguise a ZIP link or special mode as an empty directory', async () => {
    for (const unixMode of [0o120777, 0o010777]) {
      await expect(
        extract(
          root,
          buildZip([{ name: 'link/', unixMode, hostByte: 0 }]),
          `mode-${unixMode}.zip`
        )
      ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    }
  });

  it.each(['Series 1/IM1', 'CT Thorax/IM-0001.dcm'])(
    'accepts ordinary interior spaces in %s',
    async (name) => {
      const data = makeSyntheticDicom();
      expect(
        (await extract(root, buildZip([{ name, data }]), 'synthetic.zip')).files
      ).toHaveLength(1);
      expect(
        (await extract(root, await buildTar([{ name, data }]), 'synthetic.tar'))
          .files
      ).toHaveLength(1);
    }
  );

  it.each(['Series /IM1', 'IM1 ', 'IM1.', 'Series:1/IM1', 'IM1:evil'])(
    'rejects unsafe path %s in ZIP and TAR',
    async (name) => {
      const data = makeSyntheticDicom();
      await expect(
        extract(root, buildZip([{ name, data }]), 'synthetic.zip')
      ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
      await expect(
        extract(root, await buildTar([{ name, data }]), 'synthetic.tar')
      ).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
    }
  );

  it('checks streamed ZIP CRC against central directory, including data descriptors', async () => {
    const data = makeSyntheticDicom();
    for (const dataDescriptor of [false, true]) {
      expect(
        (
          await extract(
            root,
            buildZip([{ name: 'IM1', data, dataDescriptor }]),
            `valid-${dataDescriptor}.zip`
          )
        ).files
      ).toHaveLength(1);
      const bad = buildZip([
        { name: 'IM1', data, dataDescriptor, centralCrc: 0 },
      ]);
      await expect(
        extract(root, bad, `bad-${dataDescriptor}.zip`)
      ).rejects.toMatchObject({ code: 'CORRUPT_ARCHIVE' });
    }
    expect(
      (
        await extract(
          root,
          buildZip([
            { name: 'IM1', data, deflate: true, dataDescriptor: true },
          ]),
          'deflated-descriptor.zip'
        )
      ).files
    ).toHaveLength(1);
    const altered = buildZip([{ name: 'IM1', data, dataDescriptor: true }]);
    altered[33] ^= 1;
    await expect(extract(root, altered, 'altered.zip')).rejects.toMatchObject({
      code: 'CORRUPT_ARCHIVE',
    });
  });

  it('rejects a ZIP truncated through its central directory', async () => {
    const valid = buildZip([{ name: 'IM1', data: makeSyntheticDicom() }]);
    await expect(
      extract(root, valid.subarray(0, valid.length - 40), 'truncated.zip')
    ).rejects.toMatchObject({ code: 'CORRUPT_ARCHIVE' });
  });

  it('rejects central-directory count and local-name mismatches', async () => {
    const concealed = buildZip([
      { name: 'IM1', data: makeSyntheticDicom() },
      { name: 'IM2', data: makeSyntheticDicom({ instance: 2 }) },
    ]);
    concealed.writeUInt16LE(1, concealed.length - 22 + 8);
    concealed.writeUInt16LE(1, concealed.length - 22 + 10);
    await expect(
      extract(root, concealed, 'concealed.zip')
    ).rejects.toMatchObject({ code: 'CORRUPT_ARCHIVE' });
    const localMismatch = buildZip([
      { name: 'IM1', data: makeSyntheticDicom() },
    ]);
    localMismatch.write('IM2', 30, 'utf8');
    await expect(
      extract(root, localMismatch, 'mismatch.zip')
    ).rejects.toMatchObject({ code: 'CORRUPT_ARCHIVE' });
  });

  it('keeps valid ZIP and TAR ordinary entries complete', async () => {
    const bytes = makeSyntheticDicom();
    expect(
      (
        await extract(
          root,
          buildZip([{ name: 'IM1', data: bytes }]),
          'synthetic.zip'
        )
      ).files
    ).toHaveLength(1);
    expect(
      (
        await extract(
          root,
          await buildTar([{ name: 'IM1', data: bytes }]),
          'synthetic.tar'
        )
      ).files
    ).toHaveLength(1);
  });

  it('records parent directory change evidence across archive A→B→A replacement', async () => {
    const source = path.join(root, 'archive.bin');
    const parked = path.join(root, 'parked.bin');
    await writeFile(source, Buffer.from('archive A'));
    const first = await hashStableFile(source);
    await rename(source, parked);
    await writeFile(source, Buffer.from('archive B'));
    await rm(source);
    await rename(parked, source);
    const fileChanged = new Date(
      Number(BigInt(first.mtimeNs) / 1_000_000n) + 5000
    );
    const fileOriginal = new Date(Number(BigInt(first.mtimeNs) / 1_000_000n));
    await utimes(source, fileChanged, fileChanged);
    await utimes(source, fileOriginal, fileOriginal);
    const changed = new Date(
      Number(BigInt(first.parentMtimeNs) / 1_000_000n) + 5000
    );
    await utimes(root, changed, changed);
    const last = await hashStableFile(source);
    expect(last.sha256).toBe(first.sha256);
    expect(last.fileId).toBe(first.fileId);
    expect(last.ctimeNs).toBe(
      String((await stat(source, { bigint: true })).ctimeNs)
    );
    expect(last.parentMtimeNs).not.toBe(first.parentMtimeNs);
  });

  it('categorizes a zero-byte incoming file as deterministic rejection', async () => {
    const file = path.join(root, 'empty.dcm');
    await writeFile(file, Buffer.alloc(0));
    await expect(classifyStrictFile(file, root)).rejects.toMatchObject({
      code: 'INVALID_STAGED_FILE',
      kind: 'REJECTED',
    });
  });

  it('rejects a staged symlink resolving outside its private extraction root', async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), 'childbex-d5-containment-')
    );
    const inside = path.join(root, 'extracted');
    const outside = path.join(root, 'outside');
    try {
      await mkdir(inside);
      await mkdir(outside);
      await writeFile(path.join(outside, 'image.dcm'), makeSyntheticDicom());
      const link = path.join(inside, 'outside');
      await symlink(
        outside,
        link,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      await expect(
        classifyStrictFile(path.join(link, 'image.dcm'), inside)
      ).rejects.toThrow('UNSAFE_STAGED_FILE');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
