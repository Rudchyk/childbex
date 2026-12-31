/**
 * Issue #81 Phase 81.4a: the local end-to-end environment. Synthetic data only.
 *
 * Real: the production GUI and backend bundles (unmodified), PostgreSQL 17,
 * Keycloak (sign-in page, issued and signed tokens, refresh, logout), Chrome.
 * Synthetic: the Keycloak realm and its users, the patient, the DICOM files.
 *
 * Builds first (docs/issue-81/ACCEPTANCE-81.4.md), then:
 *   CHILDBEX_81_DISPOSABLE=1 node scripts/issue81-e2e-stack.js [--gui enabled|disabled] [--port 4810] [--no-browser]
 *
 * Safety (fail-closed), reusing scripts/issue81-postgres-runner.js:
 * - only the owner-authorized database childbex_81_disposable, as the existing
 *   role childbex_81_tester, under the runner's lock; one fresh scratch schema
 *   issue81_<16 hex>, dropped at the end; the role is NOLOGIN again afterwards;
 * - no other database, no new role, no privilege change, no purge;
 * - the GUI bundle signs in at https://auth.childbex.com (fixed in the code).
 *   Here that name leads to a throwaway Keycloak container on 127.0.0.1, in the
 *   backend (issue81-e2e-preload.js) and in the test browser (resolver rule,
 *   certificate pinned by its key). In both, every other non-local host is
 *   refused, so the real sign-in server is never contacted;
 * - passwords, the certificate and the signing keys are random per run.
 */
'use strict';

const { randomBytes, randomUUID, createHash, X509Certificate } = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const guard = require('./issue81-postgres-guard');
const runner = require('./issue81-postgres-runner');
const scratch = require('./issue81-scratch-target');

const ROOT = path.resolve(__dirname, '..');
const BUILDS = path.join(ROOT, 'dist', '81.4b');
const KEYCLOAK_IMAGE = 'quay.io/keycloak/keycloak:26.4';
const SIGN_IN_HOST = 'auth.childbex.com';
const REALM = 'childbex';
const CLIENT = 'dashboard';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const freePort = () =>
  new Promise((done, fail) => {
    const s = net.createServer().on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });
const until = async (what, test, seconds = 120) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500))
    if (await Promise.resolve().then(test).catch(() => false)) return;
  throw new Error(`Timeout: ${what}.`);
};

// ---------------------------------------------------------------- Keycloak
const USERS = {
  reviewer1: { roles: ['doctor'], name: ['Synthetic', 'ReviewerOne'] },
  reviewer2: { roles: ['doctor'], name: ['Synthetic', 'ReviewerTwo'] },
  reader: { roles: ['user'], name: ['Synthetic', 'Reader'] },
  admin: { roles: [], client: ['admin'], name: ['Synthetic', 'Administrator'] },
};
const realm = (users, origin, tokenSeconds) => ({
  realm: REALM,
  enabled: true,
  sslRequired: 'external',
  accessTokenLifespan: tokenSeconds,
  roles: {
    realm: ['user', 'doctor', 'principle'].map((name) => ({ name })),
    client: { [CLIENT]: [{ name: 'admin' }] },
  },
  clients: [
    {
      clientId: CLIENT,
      enabled: true,
      publicClient: true,
      standardFlowEnabled: true,
      // Only for this environment's API checks (tokens without a browser).
      directAccessGrantsEnabled: true,
      redirectUris: [`${origin}/*`],
      webOrigins: [origin],
      attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': `${origin}/*##${origin}` },
    },
  ],
  users: Object.entries(users).map(([username, u]) => ({
    id: u.id,
    username,
    enabled: true,
    emailVerified: true,
    email: `${username}@example.invalid`,
    firstName: u.name[0],
    lastName: u.name[1],
    credentials: [{ type: 'password', value: u.password, temporary: false }],
    realmRoles: u.roles,
    clientRoles: u.client ? { [CLIENT]: u.client } : {},
  })),
});

const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const startKeycloak = async (dir, origin, tokenSeconds) => {
  const port = await freePort();
  const storePassword = randomBytes(16).toString('hex');
  const adminPassword = randomBytes(16).toString('hex');
  const users = Object.fromEntries(
    Object.entries(USERS).map(([k, u]) => [k, { ...u, id: randomUUID(), password: randomBytes(6).toString('hex') }])
  );
  const tls = path.join(dir, 'tls');
  const imports = path.join(dir, 'realm');
  for (const d of [tls, imports]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(imports, 'realm.json'), JSON.stringify(realm(users, origin, tokenSeconds)));
  const keytool = (...args) =>
    docker(['run', '--rm', '--network', 'none', '--user', '0', '-v', `${tls}:/tls`, '--entrypoint', 'keytool', KEYCLOAK_IMAGE, ...args]);
  keytool(
    '-genkeypair', '-alias', 'e2e', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '2', '-storetype', 'PKCS12',
    '-keystore', '/tls/server.p12', '-storepass', storePassword, '-dname', `CN=${SIGN_IN_HOST}`, '-ext', `san=dns:${SIGN_IN_HOST}`
  );
  const pem = keytool('-exportcert', '-rfc', '-alias', 'e2e', '-keystore', '/tls/server.p12', '-storepass', storePassword);
  const ca = path.join(tls, 'server.pem');
  fs.writeFileSync(ca, pem);
  const envFile = path.join(dir, 'keycloak.env');
  fs.writeFileSync(
    envFile,
    Object.entries({
      KC_BOOTSTRAP_ADMIN_USERNAME: 'e2e-admin',
      KC_BOOTSTRAP_ADMIN_PASSWORD: adminPassword,
      KC_HTTPS_KEY_STORE_FILE: '/tls/server.p12',
      KC_HTTPS_KEY_STORE_PASSWORD: storePassword,
      KC_HOSTNAME: `https://${SIGN_IN_HOST}`,
    })
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')
  );
  const name = `childbex-81-e2e-${randomBytes(4).toString('hex')}`;
  docker([
    'run', '-d', '--rm', '--name', name, '--label', 'childbex=81-e2e', '--env-file', envFile,
    '-p', `127.0.0.1:${port}:8443`, '-v', `${tls}:/tls:ro`, '-v', `${imports}:/opt/keycloak/data/import:ro`,
    // root: the key file made above is readable by its owner only.
    '--user', '0', KEYCLOAK_IMAGE, 'start-dev', '--import-realm', '--https-port=8443',
  ]);
  const stop = () => {
    try {
      docker(['stop', '-t', '2', name]);
    } catch {
      // already gone
    }
  };
  /** An HTTPS request to this container, under its public name. */
  const request = (method, url, { form, json, token } = {}) =>
    new Promise((done, fail) => {
      const payload = form ? new URLSearchParams(form).toString() : json === undefined ? undefined : JSON.stringify(json);
      const req = https.request(
        {
          host: '127.0.0.1',
          port,
          path: url,
          method,
          ca: pem,
          servername: SIGN_IN_HOST,
          agent: false,
          headers: {
            host: SIGN_IN_HOST,
            ...(payload === undefined
              ? {}
              : {
                  'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let body = null;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              // not JSON
            }
            done({ status: res.statusCode, body });
          });
        }
      );
      req.on('error', fail);
      req.end(payload);
    });
  try {
    await until(
      'Keycloak is ready',
      async () => (await request('GET', `/realms/${REALM}/.well-known/openid-configuration`)).status === 200,
      180
    );
  } catch (error) {
    let log = '';
    try {
      log = docker(['logs', '--tail', '30', name]);
    } catch {
      // no log
    }
    stop();
    throw new Error(`${error.message}\n${log}`);
  }
  const grant = async (r, form) => {
    const { status, body } = await request('POST', `/realms/${r}/protocol/openid-connect/token`, { form });
    if (status !== 200) throw new Error(`Keycloak refused a token (${status} ${body?.error ?? ''}).`);
    return body.access_token;
  };
  return {
    name,
    port,
    ca,
    users,
    stop,
    request,
    spki: createHash('sha256')
      .update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64'),
    /** An access token issued and signed by Keycloak for a synthetic user. */
    token: (user) =>
      grant(REALM, { grant_type: 'password', client_id: CLIENT, username: user, password: users[user].password, scope: 'openid' }),
    /** Keycloak's own administration API (sessions, token lifetime). */
    admin: async (method, url, json) =>
      request(method, `/admin/realms/${REALM}${url}`, {
        json,
        token: await grant('master', {
          grant_type: 'password',
          client_id: 'admin-cli',
          username: 'e2e-admin',
          password: adminPassword,
        }),
      }),
  };
};

// ------------------------------------------------------------------- data
const uuid = (n) => `81400000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PATIENT = uuid(1);
const STUDY = uuid(2);
const CT = '1.2.840.10008.5.1.4.1.1.2';
const UID = '1.2.826.0.1.3680043.10.9999';
/** key → DICOM files (docs/issue-80/verify/make-dicom.mjs) and how they are stored. */
const SERIES = {
  main: { n: 1, slices: 20, description: 'Synthetic main' },
  second: { n: 2, slices: 12, description: 'Synthetic second' },
  unverified: { n: 3, slices: 6, description: 'Synthetic, stored hash differs', hash: () => 'a'.repeat(64) },
  identity: { n: 4, slices: 6, description: 'Synthetic, image replaced' },
  large: { n: 5, slices: 361, description: 'Synthetic, 361 slices' },
};
const imageId = (key, i) => uuid(SERIES[key].n * 10_000 + i + 1);
const seriesId = (key) => uuid(100 + SERIES[key].n);
const fileName = (key, i) => path.join('synthetic', key, `${String(i + 1).padStart(4, '0')}.dcm`);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const makeDicom = (uploads, dir) => {
  const files = {};
  for (const [key, s] of Object.entries(SERIES)) {
    const tmp = path.join(dir, 'dicom', key);
    const slices = Array.from({ length: s.slices }, (_, i) => ({ instance: i + 1, ps: '0.5\\0.5', z: i * 2.5 }));
    execFileSync(process.execPath, [
      path.join(ROOT, 'docs/issue-80/verify/make-dicom.mjs'),
      tmp,
      JSON.stringify({ root: `81.4.${s.n}`, slices }),
    ]);
    fs.mkdirSync(path.join(uploads, 'synthetic', key), { recursive: true });
    files[key] = fs
      .readdirSync(tmp)
      .filter((f) => f.endsWith('.dcm'))
      .sort()
      .map((f, i) => {
        const bytes = fs.readFileSync(path.join(tmp, f));
        fs.writeFileSync(path.join(uploads, fileName(key, i)), bytes);
        // From the file itself, so file and row agree whatever its name sorts to.
        const sop = new RegExp(`${UID.replaceAll('.', '\\.')}\\.81\\.4\\.${s.n}\\.3\\.(\\d+)`).exec(bytes.toString('latin1'));
        return { sha: sha256(bytes), sop: sop[0], instance: Number(sop[1]) };
      });
    if (files[key].length !== s.slices || files[key].some((f, i) => f.instance !== i + 1))
      throw new Error(`Synthetic Series ${key} is not as expected.`);
  }
  return files;
};

const seed = async (db, files) => {
  const q = (sql, replacements) => db.query(sql, { replacements });
  await q(
    `INSERT INTO patients (id, name, slug, "creatorId", "creatorName", "createdAt", "updatedAt")
     VALUES (:PATIENT, 'Synthetic Phantom', 'synthetic-phantom', 'synthetic', 'Synthetic', now(), now())`,
    { PATIENT }
  );
  await q(
    `INSERT INTO studies (id, "patientId", "studyInstanceUid", "createdAt", "updatedAt")
     VALUES (:STUDY, :PATIENT, '2.25.8140', now(), now())`,
    { STUDY, PATIENT }
  );
  for (const [key, s] of Object.entries(SERIES)) {
    await q(
      `INSERT INTO series (id, "studyId", "seriesInstanceUid", "seriesNumber", "seriesDescription", modality, "createdAt", "updatedAt")
       VALUES (:id, :STUDY, :uid, :n, :description, 'CT', now(), now())`,
      { id: seriesId(key), STUDY, uid: `2.25.8140${s.n}`, n: s.n, description: s.description }
    );
    for (let i = 0; i < s.slices; i += 1)
      await q(
        `INSERT INTO patients_images (id, source, "seriesId", "isBrocken", status, "instanceNumber",
           "imageOrientationPatient", "imagePositionPatient", "numberOfFrames", "sopInstanceUid", "sopClassUid",
           "studyInstanceUid", "fileSha256", rows, columns, "pixelSpacing", "createdAt", "updatedAt")
         VALUES (:id, :source, :series, false, 'not_reviewed', :n, ARRAY[1,0,0,0,1,0]::double precision[],
           ARRAY[0,0,:z]::double precision[], 1, :sop, :CT, '2.25.8140', :sha, 256, 256,
           ARRAY[0.5,0.5]::double precision[], now(), now())`,
        {
          id: imageId(key, i),
          source: `/uploads/${fileName(key, i).split(path.sep).join('/')}`,
          series: seriesId(key),
          n: i + 1,
          z: i * 2.5,
          sop: files[key][i].sop,
          CT,
          sha: s.hash ? s.hash(i) : files[key][i].sha,
        }
      );
  }
};

// ------------------------------------------------------------------ stack
const build = (name) => {
  const dir = path.join(BUILDS, name);
  if (!fs.existsSync(dir))
    throw new Error(`Missing build: ${path.relative(ROOT, dir)}. See docs/issue-81/ACCEPTANCE-81.4.md.`);
  return dir;
};

/**
 * Starts everything, runs `work(stack)`, and takes everything down again.
 * Returns what the connection guard saw and any problem.
 */
const withStack = async ({ gui = 'enabled', port = 4810, tokenSeconds = 300 } = {}, work) => {
  const optIn = guard.checkOptIn(process.env);
  if (optIn.length) throw new Error(optIn.join(' '));
  const be = build('be');
  build(`gui-${gui}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'childbex-81-e2e-'));
  const guardLog = path.join(dir, 'guard.jsonl');
  fs.writeFileSync(guardLog, '');
  const uploads = path.join(dir, 'uploads');
  fs.mkdirSync(uploads);
  const origin = `http://localhost:${port}`;
  let keycloak;
  let child;
  const stopBackend = async () => {
    const old = child;
    child = undefined;
    if (!old || old.exitCode !== null || old.signalCode !== null) return;
    const gone = new Promise((done) => old.once('exit', done));
    old.kill();
    await gone;
  };

  const inside = async () => {
    let target;
    const connections = [];
    try {
      const { password, identity } = await runner.prepare(process.env);
      const env = guard.sanitizedEnv(process.env, { password, guardLog });
      target = await scratch.createTarget(env);
      const schema = await target.createSchema();
      const files = makeDicom(uploads, dir);
      keycloak = await startKeycloak(dir, origin, tokenSeconds);
      const beEnv = (name, guiName) => ({
        ...env,
        CHILDBEX_81_E2E_SCHEMA: schema,
        CHILDBEX_81_E2E_SIGN_IN_PORT: String(keycloak.port),
        CHILDBEX_81_E2E_PROCESS: name,
        CHILDBEX_API_MODE: 'PROJECT_SCOPED',
        NODE_ENV: 'production',
        NODE_EXTRA_CA_CERTS: keycloak.ca,
        PORT: String(port),
        KEYCLOAK_URL: `https://${SIGN_IN_HOST}`,
        KEYCLOAK_REALM: REALM,
        KEYCLOAK_CLIENT: CLIENT,
        UPLOAD_ROOT: uploads,
        ARCHIVES_ROOT: path.join(dir, 'archives'),
        GUI_DIR: path.relative(be, build(`gui-${guiName}`)),
      });
      const preload = path.join(__dirname, 'issue81-e2e-preload.js');
      const db = target.connect(schema);
      connections.push(db);
      await target.assertPinned(db, schema);
      // Umzug checks its table before the first migration (as in the #81 suites).
      await db.query('CREATE TABLE migrations_meta (name varchar(255) PRIMARY KEY)');
      const migrated = spawnSync(process.execPath, ['-r', preload, path.join(be, 'migrate.js'), 'up'], {
        cwd: dir,
        env: beEnv('migrate', gui),
        encoding: 'utf8',
      });
      if (migrated.status !== 0) throw new Error(`Migration failed: ${migrated.stderr}${migrated.stdout}`);
      await seed(db, files);

      const beLog = path.join(dir, 'backend.log');
      const startBackend = async (guiName = gui) => {
        await stopBackend();
        const out = fs.openSync(beLog, 'a');
        const own = spawn(process.execPath, ['-r', preload, path.join(be, 'main.js')], {
          cwd: dir,
          env: beEnv('backend', guiName),
          stdio: ['ignore', out, out],
        });
        fs.closeSync(out);
        child = own;
        await until('the backend answers', async () => (await fetch(`${origin}/api/v1/projects`)).status === 401, 60).catch(
          (error) => {
            throw new Error(`${error.message}\n${fs.readFileSync(beLog, 'utf8').slice(-3000)}`);
          }
        );
        if (own.exitCode !== null) throw new Error(`The backend ended; is port ${port} in use?\n${fs.readFileSync(beLog, 'utf8').slice(-3000)}`);
      };
      await startBackend();

      /** A request to the real API; `user`: with a token Keycloak issues now. */
      const api = async (method, url, { user, token, json, headers } = {}) => {
        const bearer = token ?? (user ? await keycloak.token(user) : undefined);
        const res = await fetch(`${origin}/api/v1${url}`, {
          method,
          headers: {
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            ...(json === undefined ? {} : { 'content-type': 'application/json' }),
            ...headers,
          },
          body: json === undefined ? undefined : JSON.stringify(json),
        });
        const text = await res.text();
        let body = text;
        try {
          body = JSON.parse(text);
        } catch {
          // not JSON
        }
        return { status: res.status, body };
      };

      // Projects through the real API, as the technical administrator. There is
      // no API that adds a Series to a project: that part is SQL.
      const projects = {};
      for (const [key, name, members] of [
        ['A', 'Synthetic project A', Object.keys(SERIES)],
        ['B', 'Synthetic project B', ['main']],
      ]) {
        const made = await api('POST', '/projects', { user: 'admin', json: { slug: `synthetic-${key.toLowerCase()}`, name } });
        if (made.status !== 201) throw new Error(`Project not created: ${made.status} ${JSON.stringify(made.body)}`);
        projects[key] = made.body.id;
        for (const member of members)
          await db.query(
            `INSERT INTO project_series ("projectId", "seriesId", "addedById", "addedByName", "addedAt", provenance)
             VALUES (:project, :series, 'synthetic', 'Synthetic', now(), 'initial')`,
            { replacements: { project: made.body.id, series: seriesId(member) } }
          );
      }

      /** Replaces a stored file (other pixels, same UIDs) as a new image version. */
      const replaceImage = async (key, i) => {
        const file = path.join(uploads, fileName(key, i));
        const bytes = fs.readFileSync(file);
        bytes[bytes.length - 1] ^= 1;
        fs.writeFileSync(file, bytes);
        await db.query('UPDATE patients_images SET "fileSha256" = :sha WHERE id = :id', {
          replacements: { sha: sha256(bytes), id: imageId(key, i) },
        });
      };

      const inProject = (project) => `/projects/${projects[project]}/patients/${PATIENT}`;
      await work({
        origin,
        dir,
        identity,
        schema,
        db,
        keycloak,
        api,
        projects,
        files,
        uploads,
        replaceImage,
        startBackend,
        stopBackend,
        // Only this environment is reachable from the test browser.
        chromeArgs: [
          `--host-resolver-rules=MAP ${SIGN_IN_HOST} 127.0.0.1:${keycloak.port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
          `--ignore-certificate-errors-spki-list=${keycloak.spki}`,
        ],
        backendLog: () => fs.readFileSync(beLog, 'utf8'),
        url: (project, key) => `${origin}${inProject(project)}/studies/${STUDY}/series/${seriesId(key)}`,
        seriesPath: (project, key) => `${inProject(project)}/series/${seriesId(key)}`,
        studySeriesPath: (project, key) => `${inProject(project)}/studies/${STUDY}/series/${seriesId(key)}`,
        PATIENT,
        STUDY,
        SERIES,
        seriesId,
        imageId,
      });
    } finally {
      await stopBackend();
      for (const c of connections) await c.close().catch(() => undefined);
      if (target) await target.close();
    }
  };

  try {
    const { cleanupProblems, leftovers } = await runner.withTestRole(process.env, {}, inside);
    const seen = runner.evaluateGuardLog(fs.readFileSync(guardLog, 'utf8'));
    return {
      connections: Object.fromEntries(
        Object.entries(seen.bySuite).map(([k, v]) => [k, { connections: v.connections, targets: [...v.targets] }])
      ),
      refused: seen.entries.filter((e) => !e.allowed),
      problems: [
        ...seen.problems,
        ...cleanupProblems,
        ...(leftovers.length ? [`Scratch schemas left behind (dropped now): ${leftovers.join(', ')}`] : []),
      ],
    };
  } finally {
    keycloak?.stop();
    for (let i = 0; i < 6; i += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
  }
};

// --------------------------------------------------------------- by hand
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const HELP = `Commands (type one and press Enter):
  browser    another, separate browser (a second workstation)
  freeze     start the maintenance freeze      unfreeze   end it
  offline    stop the backend                  online     start it again
  archive    archive project A                 restore    restore it
  replace    replace the file of slice 3 of "Synthetic, image replaced"
  rows       stored annotations (state only, no content)
  help       this list                         quit       end and remove everything`;

const interactive = async (options, browser) => {
  console.log('Starting (about a minute)...');
  const result = await withStack(options, async (s) => {
    let n = 0;
    const openBrowser = () => {
      n += 1;
      spawn(
        CHROME,
        [`--user-data-dir=${path.join(s.dir, `chrome-${n}`)}`, '--no-first-run', '--no-default-browser-check', ...s.chromeArgs, s.origin],
        { stdio: 'ignore', detached: true }
      ).unref();
    };
    console.log(`\nReady: ${s.origin} (annotation persistence: ${options.gui})`);
    console.log('Use only the browser this opens: it signs in at the local Keycloak, never at the real server.\n');
    console.log('Synthetic accounts (this run only):');
    for (const [name, u] of Object.entries(s.keycloak.users))
      console.log(`  ${name.padEnd(10)} password ${u.password}   ${[...u.roles, ...(u.client ?? [])].join(', ')}`);
    console.log(`\n${HELP}\n`);
    if (browser) openBrowser();
    const call = async (what, request) => {
      const r = await request;
      console.log(r.status < 300 ? `${what}: done` : `${what}: refused (${r.status} ${r.body?.code ?? r.body?.message ?? ''})`);
    };
    const commands = {
      browser: openBrowser,
      freeze: () => call('freeze', s.api('POST', '/review/freeze', { user: 'admin', json: { reason: 'Synthetic maintenance' } })),
      unfreeze: () => call('unfreeze', s.api('POST', '/review/unfreeze', { user: 'admin' })),
      offline: () => s.stopBackend().then(() => console.log('backend stopped')),
      online: () => s.startBackend().then(() => console.log('backend started')),
      archive: () => call('archive', s.api('POST', `/projects/${s.projects.A}/archive`, { user: 'admin' })),
      restore: () => call('restore', s.api('POST', `/projects/${s.projects.A}/restore`, { user: 'admin' })),
      replace: () => s.replaceImage('identity', 2).then(() => console.log('slice 3 replaced')),
      rows: async () => {
        const [rows] = await s.db.query(
          `SELECT p.name AS project, se."seriesDescription" AS series, i."instanceNumber" AS slice, a.kind, a.revision, a.deleted
           FROM project_image_annotations a
           JOIN research_projects p ON p.id = a."projectId"
           JOIN series se ON se.id = a."seriesId"
           JOIN patients_images i ON i.id = a."patientImageId"
           ORDER BY a."createdAt"`
        );
        console.table(rows);
      },
      help: () => console.log(HELP),
    };
    const lines = require('node:readline').createInterface({ input: process.stdin });
    process.once('SIGINT', () => lines.close());
    for await (const line of lines) {
      const command = line.trim().toLowerCase();
      if (command === 'quit') break;
      if (!command) continue;
      try {
        if (Object.hasOwn(commands, command)) await commands[command]();
        else console.log(`Unknown command. ${HELP}`);
      } catch (error) {
        console.log(`${command}: ${error.message}`);
      }
    }
    lines.close();
    console.log('Removing the environment...');
  });
  console.log(
    result.problems.length
      ? `Problems:\n- ${result.problems.join('\n- ')}`
      : 'Removed: backend, Keycloak, scratch schema, files. The test role is disabled again.'
  );
  return result.problems.length ? 1 : 0;
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const value = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const gui = value('--gui', 'enabled');
  Promise.resolve()
    .then(() => {
      if (!['enabled', 'disabled'].includes(gui)) throw new Error('Use --gui enabled or --gui disabled.');
      return interactive({ gui, port: Number(value('--port', 4810)) }, !args.includes('--no-browser'));
    })
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`### Issue #81 e2e environment: REFUSED/FAILED\n${error.message}`);
      process.exit(1);
    });
}

module.exports = { withStack };
