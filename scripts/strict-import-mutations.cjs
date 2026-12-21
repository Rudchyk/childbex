const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** #101.3D.5: each mutation runs in a disposable source copy, never in the worktree. */
const repo = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-101-mut-'));
const src = path.join(temp, 'apps/be/src');
fs.mkdirSync(path.dirname(src), { recursive: true });
fs.cpSync(path.join(repo, 'apps/be/src'), src, { recursive: true });
fs.symlinkSync(
  path.join(repo, 'node_modules'),
  path.join(temp, 'node_modules'),
  'dir'
);
fs.symlinkSync(path.join(repo, 'libs'), path.join(temp, 'libs'), 'dir');
const swc = JSON.parse(
  fs.readFileSync(path.join(repo, 'apps/be/.spec.swcrc'), 'utf8')
);
swc.module = { type: 'commonjs' };
const reporter = path.join(temp, 'quiet-reporter.js');
fs.writeFileSync(
  reporter,
  `const fs=require('node:fs');class Reporter{onRunComplete(_,results){fs.writeFileSync(process.env.MUTATION_REPORT,JSON.stringify({success:results.success,failedTests:results.numFailedTests,failedSuites:results.numFailedTestSuites,runtimeErrors:results.numRuntimeErrorTestSuites,pendingSuites:results.numPendingTestSuites,suites:results.testResults.map(s=>({path:s.testFilePath,setupError:!!s.testExecError,error:s.testExecError?.message||s.failureMessage||'',status:s.status,tests:s.testResults.map(t=>({name:t.fullName,status:t.status,messages:t.failureMessages}))}))}))}}module.exports=Reporter;`
);
const config = {
  rootDir: temp,
  testEnvironment: 'node',
  transform: { '^.+\\.[tj]sx?$': ['@swc/jest', swc] },
  transformIgnorePatterns: ['node_modules/(?!slug/)'],
  moduleNameMapper: {
    '^@libs/(.*)$': '<rootDir>/libs/$1/src',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  reporters: [reporter],
};
const files = {
  manifest: path.join(src, 'services/strict-import/manifest.ts'),
  dicom: path.join(src, 'services/strict-import/strict-dicom.ts'),
  elements: path.join(src, 'services/strict-import/strict-elements.ts'),
  identity: path.join(src, 'services/strict-import/identity-plan.ts'),
  entries: path.join(src, 'services/archive/archive.entries.ts'),
  formats: path.join(src, 'services/archive/archive.formats.ts'),
};
const tests = {
  manifest: path.join(src, 'services/strict-import/manifest.spec.ts'),
  identity: path.join(src, 'services/strict-import/identity-plan.spec.ts'),
  remediation: path.join(
    src,
    'services/strict-import/strict-remediation.spec.ts'
  ),
  integration: path.join(
    src,
    'services/strict-import/identity-plan.integration.spec.ts'
  ),
  lifecycle: path.join(src, 'services/archive/archive.formats.spec.ts'),
};
const databaseEnvironment = () => {
  const loaded = require(path.join(repo, 'node_modules/dotenv')).config({
    path: path.join(repo, 'apps/be/.env.local'),
    quiet: true,
  });
  const raw = loaded.parsed?.TEST_DATABASE_URL;
  if (!raw) throw Error('Guarded TEST_DATABASE_URL unavailable');
  const url = new URL(raw);
  if (
    url.pathname !== '/childbex_test' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    (url.port && url.port !== '5432')
  )
    throw Error('Unsafe PostgreSQL target');
  const gateway = fs
    .readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .find((fields) => fields[1] === '00000000')?.[2]
    ?.match(/../g)
    ?.reverse()
    .map((byte) => parseInt(byte, 16))
    .join('.');
  if (
    !gateway ||
    (process.env.CHILDBEX_TEST_WSL_HOST &&
      process.env.CHILDBEX_TEST_WSL_HOST !== gateway)
  )
    throw Error('WSL gateway verification failed');
  url.hostname = gateway;
  return { TEST_DATABASE_URL: url.href, CHILDBEX_TEST_WSL_HOST: gateway };
};
const original = Object.fromEntries(
  Object.entries(files).map(([key, file]) => [
    key,
    fs.readFileSync(file, 'utf8'),
  ])
);
const replace = (text, from, to) => {
  const pattern = new RegExp(
    from
      .trim()
      .split(/\s+/)
      .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+')
  );
  if (!pattern.test(text)) throw Error(`Mutation anchor missing: ${from}`);
  return text.replace(pattern, to);
};
const mutations = [
  [
    'D-M1',
    'dicom',
    'manifest',
    'accepts a supported native single-frame CT',
    (s) =>
      replace(
        s,
        "createHash('sha256').update(bytes).digest('hex')",
        "'0'.repeat(64)"
      ),
  ],
  [
    'D-M2',
    'manifest',
    'manifest',
    'requires exact complete equality',
    (s) =>
      replace(
        s,
        'canonicalManifestBytes(a).equals(canonicalManifestBytes(b))',
        'a.instances.every((entry, i) => JSON.stringify(entry) === JSON.stringify(b.instances[i]))'
      ),
  ],
  [
    'D-M3',
    'manifest',
    'manifest',
    'requires exact complete equality',
    (s) =>
      replace(
        s,
        'canonicalManifestBytes(a).equals(canonicalManifestBytes(b))',
        'b.instances.every((entry, i) => JSON.stringify(entry) === JSON.stringify(a.instances[i]))'
      ),
  ],
  [
    'D-M4',
    'identity',
    'identity',
    'rejects cross-patient Study',
    (s) =>
      replace(s, 'if (study.patientId !== binding.patientId)', 'if (false)'),
  ],
  [
    'D-M5',
    'identity',
    'identity',
    'rejects cross-series SOP',
    (s) => replace(s, 'if (!candidateIds.has(image.seriesId))', 'if (false)'),
  ],
  [
    'D-M6',
    'manifest',
    'manifest',
    'rejects conflicting duplicates and broken-only series',
    (s) =>
      replace(
        s,
        'for (const item of bySop.values()) {',
        "for (const item of [...bySop.values()].filter((entry) => entry.classification === 'USABLE')) {"
      ),
  ],
  [
    'D-M7',
    'identity',
    'identity',
    'rejects changed actual bytes',
    (s) =>
      replace(
        s,
        'const instance = parsed.instance;',
        'const instance = { ...parsed.instance, fileSha256: row.fileSha256 ?? parsed.instance.fileSha256 };'
      ),
  ],
  [
    'D-M8',
    'identity',
    'identity',
    'never returns a partial multi-series plan',
    (s) =>
      replace(
        s,
        "throw new StrictImportError('IMMUTABLE_SERIES_MISMATCH');",
        'continue;'
      ),
  ],
  [
    'D-M9',
    'manifest',
    'manifest',
    'rejects conflicting duplicates and broken-only series',
    (s) =>
      replace(
        s,
        "if (!group.some((item) => item.classification === 'USABLE'))",
        'if (false)'
      ),
  ],
  [
    'D-M10',
    'identity',
    'identity',
    'requires the exact durable actor',
    (s) =>
      replace(
        replace(
          s,
          'binding.sessionVersion !== 3 ||\n    binding.actorId !== actorId ||',
          'binding.sessionVersion !== 3 ||\n    false ||'
        ),
        'intent.actorId !== actorId || intent.targetKind',
        'false || intent.targetKind'
      ),
  ],
  [
    'D-M11',
    'dicom',
    'manifest',
    'verifies DICOMDIR by object identity',
    (s) =>
      replace(
        s,
        '(metaClass !== sopClassUid || metaSop !== sopInstanceUid)',
        '(false)'
      ),
  ],
  [
    'D-M12',
    'dicom',
    'manifest',
    'rejects malformed UI encodings',
    (s) => replace(s, 'if (!validUid(value))', 'if (false)'),
  ],
  [
    'D-M13',
    'dicom',
    'manifest',
    'rejects ambiguous input',
    (s) =>
      replace(
        s,
        "if (parsed.length !== 1) throw new StrictImportError('UNIDENTIFIABLE_DICOM');",
        "if (parsed.length !== 1) throw new StrictImportError('CONFIRMED_NON_DICOM');"
      ),
  ],
  [
    'D-M14',
    'dicom',
    'remediation',
    'keeps raw datasets and encapsulated native payloads outside USABLE',
    (s) =>
      replace(
        replace(
          replace(
            s,
            '![IMPLICIT_LE, EXPLICIT_LE].includes(transferSyntax) ||\n    sopClass !== CT_CLASS',
            'false ||\n    sopClass !== CT_CLASS'
          ),
          "if (pixel.encapsulatedPixelData) return 'UNSUPPORTED_REPRESENTATION';",
          ''
        ),
        "if (pixel.length !== expected) return 'PIXEL_DATA_INCOMPLETE';",
        "if (!pixel.encapsulatedPixelData && pixel.length !== expected) return 'PIXEL_DATA_INCOMPLETE';"
      ),
  ],
  [
    'D-M14i',
    'dicom',
    'remediation',
    'keeps raw datasets and encapsulated native payloads outside USABLE',
    (s) =>
      replace(
        s,
        "if (pixel.encapsulatedPixelData) return 'UNSUPPORTED_REPRESENTATION';",
        ''
      ),
    'undefined-length encapsulated Pixel Data fails elementComplete, so removing this guard cannot make it USABLE',
  ],
  [
    'D-M15',
    'dicom',
    'manifest',
    'keeps damaged or unsupported images trackable',
    (s) =>
      replace(s, 'if (framesText && !/^1 ?$/.test(framesText))', 'if (false)'),
  ],
  [
    'D-M16',
    'identity',
    'identity',
    'rejects missing file',
    (s) =>
      replace(
        s,
        "throw new StrictImportError(\n      'EXISTING_FILE_UNVERIFIABLE',\n      'READINESS_REQUIRED'\n    );",
        "return { instance: { studyInstanceUid: series.studyInstanceUid, seriesInstanceUid: series.seriesInstanceUid, sopInstanceUid: row.sopInstanceUid, fileSha256: row.fileSha256, byteLength: Number(row.fileSize), classification: 'USABLE', filePath: '', fileId: '' }, observation: { imageId: row.id, source: row.source, fileId: '', sha256: row.fileSha256, byteLength: Number(row.fileSize) } };"
      ),
  ],
  [
    'D-M17',
    'identity',
    'identity',
    'returns NEW_SERIES only',
    (s) =>
      replace(
        s,
        'if (observation.globalCount !== BigInt(observation.images.length))',
        'if (false)'
      ),
  ],
  [
    'D-M18',
    'identity',
    'identity',
    'binds archive provenance',
    (s) =>
      replace(s, 'archive.sha256 !== binding.archiveSha256 ||', 'false ||'),
  ],
  [
    'D-M19',
    'dicom',
    'manifest',
    'applies the approved patient metadata policy',
    (s) =>
      replace(
        s,
        'if (ids.size > 1 || issuers.size > 1 || dates.size > 1)',
        'if (dates.size > 1)'
      ),
  ],
  [
    'D-M20',
    'entries',
    'manifest',
    'strict extraction retains an image named DICOMDIR',
    (s) =>
      replace(
        s,
        'if (!this.inspectAllFiles && isJunkPath(segments))',
        'if (isJunkPath(segments))'
      ),
  ],
  [
    'D6-N1',
    'formats',
    'lifecycle',
    'observes an early reader rejection',
    (s) => replace(s, 'void readerReady.catch(noop);', ''),
  ],
  [
    'D6-M2',
    'elements',
    'remediation',
    'scans past encapsulated Pixel Data',
    (s) =>
      replace(
        s,
        'stream.seek(end - stream.position);\n        pixelComplete = true;',
        'return { pixel, pixelComplete: false };'
      ),
  ],
  [
    'D6-N3',
    'elements',
    'integration',
    'rejects patient and SOP substitution after encapsulated Pixel Data',
    (s) =>
      replace(
        s,
        'stream.seek(end - stream.position);\n        pixelComplete = true;',
        'return { pixel, pixelComplete: false };'
      ),
  ],
  [
    'D6-M7a',
    'dicom',
    'remediation',
    'accepts ASCII identifiers under recognized single-byte charsets',
    (s) => replace(s, "'ISO_IR 144',", ''),
  ],
  [
    'D6-M7b',
    'dicom',
    'remediation',
    'accepts ASCII identifiers under recognized single-byte charsets',
    (s) =>
      replace(
        s,
        "if (encoding === 'ascii' && [...raw].some((byte) => byte > 127))",
        'if (false)'
      ),
  ],
  [
    'D6-M1',
    'formats',
    'remediation',
    'rejects ZIP link mode with host byte 0',
    (s) =>
      replace(
        s,
        'sink.strict || verMade >> 8 === ZIP_HOST_UNIX',
        'verMade >> 8 === ZIP_HOST_UNIX'
      ),
  ],
  [
    'D6-N2a',
    'entries',
    'remediation',
    'accepts ordinary interior spaces in Series 1/IM1',
    (s) => replace(s, '/:|[. ]$/.test(segment)', '/[ :]|[. ]$/.test(segment)'),
  ],
  [
    'D6-N2b',
    'entries',
    'remediation',
    'rejects unsafe path IM1:evil',
    (s) => replace(s, '/:|[. ]$/.test(segment)', '/[. ]$/.test(segment)'),
  ],
  [
    'D6-N2c',
    'entries',
    'remediation',
    'rejects unsafe path IM1 ',
    (s) => replace(s, '/:|[. ]$/.test(segment)', '/:|[.]$/.test(segment)'),
  ],
  [
    'D6-N4',
    'formats',
    'remediation',
    'checks streamed ZIP CRC against central directory',
    (s) =>
      replace(
        s,
        'return sink.strict ? verifyZipCrc(stream, centralCrc) : stream;',
        'return stream;'
      ),
  ],
  [
    'D6-PADDING',
    'elements',
    'remediation',
    'scans past encapsulated Pixel Data',
    (s) =>
      replace(
        s,
        'if (pixel && element.tag !== TRAILING_PADDING)',
        'if (pixel)'
      ),
  ],
  [
    'D5-M01',
    'dicom',
    'manifest',
    'applies the approved patient metadata policy',
    (s) => replace(s, 'dates.size > 1', 'false'),
  ],
  [
    'D5-M02',
    'identity',
    'integration',
    'verifies actual bytes and distinguishes existing membership',
    (s) => replace(s, 'if (!member?.present)', 'if (false)'),
  ],
  [
    'D5-M03',
    'dicom',
    'remediation',
    'requires the exact complete native payload length',
    (s) => replace(s, 'if (pixel.length !== expected)', 'if (false)'),
  ],
  [
    'D5-M04',
    'dicom',
    'remediation',
    'requires actual complete Pixel Data',
    (s) =>
      replace(
        replace(
          s,
          'parsed.damagedPayload || (!!scan.pixel && !scan.pixelComplete)',
          'parsed.damagedPayload'
        ),
        'if (!elementComplete(pixel, data.byteArray.length))',
        'if (false)'
      ),
  ],
  [
    'D5-M05',
    'dicom',
    'remediation',
    'does not mark invalid geometry usable',
    (s) => replace(s, '!validPlane ||', 'false ||'),
  ],
  [
    'D5-M06a',
    'dicom',
    'remediation',
    'requires the exact complete native payload length',
    (s) => replace(s, 'bits !== 16 ||', 'false ||'),
  ],
  [
    'D5-M06b',
    'dicom',
    'remediation',
    'requires the exact complete native payload length',
    (s) => replace(s, "photo !== 'MONOCHROME2' ||", 'false ||'),
  ],
  [
    'D5-M07',
    'dicom',
    'remediation',
    'rejects damaged Part 10 markers and false DICOMDIR objects',
    (s) =>
      replace(
        s,
        'if (metaClass === DICOMDIR_CLASS) {',
        "if (metaClass === DICOMDIR_CLASS) { return { kind: 'EXCLUDED_DICOMDIR', reason: 'VERIFIED_DICOMDIR' };"
      ),
  ],
  [
    'D5-M08',
    'identity',
    'integration',
    'runs patient consistency and second archive verification',
    (s) =>
      replace(
        s,
        'const finalArchive = await verifyArchiveProvenance(assembledPath, binding);',
        'const finalArchive = archive;'
      ),
  ],
  [
    'D5-M09',
    'identity',
    'integration',
    'rejects concealed ZIP entries and unauthorized actors',
    (s) =>
      replace(
        s,
        'archiveLimits,\n      true\n    );',
        'archiveLimits,\n      false\n    );'
      ),
  ],
  [
    'D5-M10',
    'identity',
    'integration',
    'runs patient consistency and second archive verification',
    (s) =>
      replace(
        s,
        'checkPatientConsistency(patients)',
        'checkPatientConsistency([])'
      ),
  ],
  [
    'D5-M11',
    'identity',
    'integration',
    'enforces a PostgreSQL read-only transaction',
    (s) =>
      replace(
        s,
        "await db.query('SET TRANSACTION READ ONLY', { transaction });",
        'void transaction;'
      ),
  ],
  [
    'D5-M12',
    'dicom',
    'remediation',
    'records parent directory change evidence',
    (s) => replace(s, 'ctimeNs: String(after.ctimeNs)', "ctimeNs: '0'"),
  ],
  [
    'D5-M13',
    'identity',
    'identity',
    'rejects a trashed EXISTING patient even if a stale membership',
    (s) =>
      replace(s, ': !patient || !!patient.deletedAt', ': !patient || false'),
  ],
  [
    'D5-M14',
    'identity',
    'integration',
    'rejects a reserved NEW UUID already in use',
    (s) => replace(s, '? !!patient', '? false'),
  ],
  [
    'D5-M15',
    'identity',
    'integration',
    'rejects database intent expiry',
    (s) =>
      replace(
        s,
        'now.getTime() >= new Date(intent.expiresAt).getTime()',
        'false'
      ),
  ],
  [
    'D5-M16',
    'identity',
    'integration',
    'rechecks the authoritative binding at handoff',
    (s) =>
      replace(
        s,
        'const finalBinding = await sessions.projectPlanningArchive(\n      uploadId,\n      actor.id,\n      projectId\n    );',
        'const finalBinding = { binding, assembledPath };'
      ),
  ],
  [
    'D5-M17',
    'identity',
    'integration',
    're-resolves an existing source after reading its bytes',
    (s) =>
      replace(
        s,
        'again = await resolveStoredFile(row.source, rootPath);',
        'again = resolved;'
      ),
  ],
  [
    'D5-M18',
    'identity',
    'integration',
    'rechecks the authoritative binding at handoff',
    (s) =>
      replace(s, "finalBinding.binding.state !== 'HASH_BOUND' ||", 'false ||'),
  ],
  [
    'D5-M19',
    'dicom',
    'remediation',
    'rejects a raw dataset when both parser interpretations appear valid',
    (s) => replace(s, 'if (parsed.length !== 1)', 'if (parsed.length < 1)'),
  ],
  [
    'D5-M20',
    'dicom',
    'remediation',
    'rejects a staged symlink resolving outside',
    (s) => replace(s, 'if (!insideRoot(root, target))', 'if (false)'),
  ],
  [
    'D5-F01',
    'entries',
    'remediation',
    'rejects duplicate or colliding ZIP entries',
    (s) => replace(s, 'if (this.strictPaths.has(canonical))', 'if (false)'),
  ],
  [
    'D5-F02',
    'entries',
    'remediation',
    'rejects payload or unsafe ZIP name',
    (s) =>
      replace(
        s,
        'if (this.inspectAllFiles && payloadSize !== 0)',
        'if (false)'
      ),
  ],
  [
    'D5-F03',
    'entries',
    'remediation',
    'rejects ZIP symlink and TAR dangling hardlink',
    (s) =>
      replace(
        replace(
          s,
          'if (this.inspectAllFiles) throw unsafe(`${kind} entry`);',
          'if (false) throw unsafe(`${kind} entry`);'
        ),
        'this.stats.filesWritten + this.stats.directories !== expected',
        'false'
      ),
  ],
  [
    'D5-F04',
    'elements',
    'remediation',
    'rejects truncated identity, geometry and repeated top-level tags',
    (s) =>
      replace(
        s,
        'seen.has(element.tag) ||\n      (previous && previous >= element.tag)',
        'false'
      ),
  ],
  [
    'D5-F05',
    'dicom',
    'remediation',
    'rejects deflated syntax before invoking',
    (s) => replace(s, 'if (transferSyntax === DEFLATED_LE)', 'if (false)'),
  ],
  [
    'D5-F06',
    'dicom',
    'remediation',
    'keeps known unsupported image class',
    (s) =>
      replace(
        s,
        'if (!KNOWN_IMAGE_CLASSES.has(sopClassUid))',
        'if (sopClassUid !== CT_CLASS)'
      ),
  ],
  [
    'D5-F07',
    'dicom',
    'remediation',
    'treats Patient Name decoding as diagnostic',
    (s) =>
      replace(
        s,
        'if (supported) {\n      try {\n        patientName',
        'if (true) {\n      try {\n        patientName'
      ),
  ],
  [
    'D5-F08',
    'dicom',
    'remediation',
    'rejects damaged Part 10 markers and false DICOMDIR objects',
    (s) =>
      replace(
        s,
        "throw new StrictImportError('UNIDENTIFIABLE_DICOM');\n  if (definiteAuxiliary(bytes))",
        "throw new StrictImportError('CONFIRMED_NON_DICOM');\n  if (definiteAuxiliary(bytes))"
      ),
  ],
  [
    'D5-F09',
    'manifest',
    'remediation',
    'validates runtime primitives, freezes identity',
    (s) => replace(s, "typeof value === 'string' &&", 'true &&'),
  ],
  [
    'D5-F10',
    'manifest',
    'remediation',
    'validates runtime primitives, freezes identity',
    (s) =>
      replace(
        s,
        'Object.freeze({ sopInstanceUid, fileSha256, byteLength })',
        '({ sopInstanceUid, fileSha256, byteLength })'
      ),
  ],
  [
    'D5-F11',
    'dicom',
    'remediation',
    'records parent directory change evidence',
    (s) =>
      replace(
        s,
        'parentMtimeNs: String(parentAfter.mtimeNs)',
        "parentMtimeNs: '0'"
      ),
  ],
  [
    'D5-F12',
    'dicom',
    'remediation',
    'treats Patient Name decoding as diagnostic',
    (s) => replace(s, 'ignoreBOM: true', 'ignoreBOM: false'),
  ],
];

const run = (test, pattern, label) => {
  const report = path.join(temp, `${label}.json`);
  const args = [
    path.join(repo, 'node_modules/jest/bin/jest.js'),
    '--config',
    JSON.stringify(config),
    '--runInBand',
    '--runTestsByPath',
    tests[test],
    '--testNamePattern',
    pattern,
    '--silent',
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: temp,
    env: {
      ...process.env,
      ...(test === 'integration'
        ? databaseEnvironment()
        : {
            TEST_DATABASE_URL: '',
            DB_USER: 'synthetic',
            DB_PASS: 'synthetic',
            DB_NAME: 'synthetic',
            DB_HOST: '127.0.0.1',
          }),
      MUTATION_REPORT: report,
    },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (!fs.existsSync(report))
    throw Error(`${label}: no report: ${result.stderr.slice(-500)}`);
  return {
    ...JSON.parse(fs.readFileSync(report, 'utf8')),
    processStatus: result.status,
    processError:
      test === 'integration' ? '[redacted]' : result.stderr.slice(-1200),
    processOutput:
      test === 'integration' ? '[redacted]' : result.stdout.slice(-1200),
  };
};

try {
  const selected = process.argv.slice(2);
  for (const [
    id,
    fileKey,
    testKey,
    pattern,
    mutate,
    equivalence,
  ] of mutations) {
    if (selected.length && !selected.includes(id)) continue;
    const baseline = run(testKey, pattern, `${id}-baseline`);
    const baselinePassed =
      baseline.suites
        .flatMap((suite) => suite.tests)
        .some(
          (test) => test.status === 'passed' && test.name.includes(pattern)
        ) &&
      !baseline.suites.some((suite) => suite.setupError) &&
      baseline.failedTests === 0;
    if (!baselinePassed)
      throw Error(
        `${id}: baseline failed ${JSON.stringify(baseline).slice(-1500)}`
      );
    const mutated = mutate(original[fileKey]);
    fs.writeFileSync(files[fileKey], mutated);
    let mutant;
    try {
      mutant = run(testKey, pattern, `${id}-mutated`);
    } finally {
      fs.writeFileSync(files[fileKey], original[fileKey]);
    }
    const targetedFailure = mutant.suites
      .flatMap((suite) => suite.tests)
      .some((test) => test.status === 'failed' && test.name.includes(pattern));
    const setupFailure = mutant.suites.some((suite) => suite.setupError);
    const equivalent =
      !targetedFailure &&
      !setupFailure &&
      mutant.failedTests === 0 &&
      !!equivalence;
    process.stdout.write(
      `${id} baseline=PASS mutant=${
        targetedFailure
          ? 'DETECTED'
          : equivalent
          ? 'EQUIVALENT'
          : mutant.failedTests === 0 && !setupFailure
          ? 'SURVIVED'
          : 'OTHER_FAILURE'
      } setup=${setupFailure ? 'FAIL' : 'OK'}\n`
    );
    if (equivalent) process.stdout.write(`${id} proof=${equivalence}\n`);
    if (!targetedFailure && !equivalent)
      process.stdout.write(
        `${id} details=${JSON.stringify({
          success: mutant.success,
          failedTests: mutant.failedTests,
          failedSuites: mutant.failedSuites,
          runtimeErrors: mutant.runtimeErrors,
          pendingSuites: mutant.pendingSuites,
          suites: mutant.suites.map((suite) => ({
            error:
              testKey === 'integration'
                ? '[redacted]'
                : suite.error.slice(0, 700),
            tests: suite.tests.filter((test) => test.status === 'failed'),
            testStatuses: suite.tests.map((test) => test.status),
            status: suite.status,
          })),
          processStatus: mutant.processStatus,
          processError: mutant.processError,
          processOutput: mutant.processOutput,
        })}\n`
      );
    if ((!targetedFailure && !equivalent) || setupFailure) process.exitCode = 1;
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
