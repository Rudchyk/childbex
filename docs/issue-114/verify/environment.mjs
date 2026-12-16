// Issue #114: the local environment of the sign-in checks. Synthetic accounts only.
//
// Real: Keycloak 26.4 in a throwaway container (its own sign-in page, signed
// tokens, refresh, logout, session administration), keycloak-js, Chrome.
// Simulated: the backend. A small server hands out the GUI build and answers
// the API; it accepts only tokens that this Keycloak signed and that have not
// expired, like the real backend, and stores nothing. No database is used.
//
// The GUI signs in at https://auth.childbex.com (fixed in the code). In the
// test browser that name leads to the container and every other non-local host
// is refused, so the real sign-in server is never contacted. Passwords and the
// certificate are random per run.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, randomUUID, verify, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { sleep } from '../../issue-80/verify/cdp.mjs';

const IMAGE = 'quay.io/keycloak/keycloak:26.4';
const HOST = 'auth.childbex.com';
const ISSUER = `https://${HOST}/realms/childbex`;
export const USERS = { alpha: ['doctor'], beta: ['doctor'] };

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const freePort = () =>
  new Promise((done, fail) => {
    const s = net.createServer().on('error', fail);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
  });
export const until = async (what, test, seconds = 20) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150))
    if (await Promise.resolve().then(test).catch(() => false)) return;
  throw new Error(`timeout: ${what}`);
};

const startKeycloak = async (dir, origins) => {
  const port = await freePort();
  const storePassword = randomBytes(16).toString('hex');
  const adminPassword = randomBytes(16).toString('hex');
  const users = Object.fromEntries(Object.entries(USERS).map(([name, roles]) => [name, { roles, id: randomUUID(), password: randomBytes(8).toString('hex') }]));
  const tls = join(dir, 'tls');
  const imports = join(dir, 'realm');
  mkdirSync(tls);
  mkdirSync(imports);
  writeFileSync(join(imports, 'realm.json'), JSON.stringify({
    realm: 'childbex', enabled: true, sslRequired: 'external', accessTokenLifespan: 300,
    roles: { realm: ['user', 'doctor', 'principle'].map((name) => ({ name })), client: { dashboard: [{ name: 'admin' }] } },
    clients: [{
      clientId: 'dashboard', enabled: true, publicClient: true, standardFlowEnabled: true,
      redirectUris: origins.map((o) => `${o}/*`), webOrigins: origins,
      attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': origins.map((o) => `${o}/*##${o}`).join('##') },
    }],
    users: Object.entries(users).map(([username, u]) => ({
      id: u.id, username, enabled: true, emailVerified: true, email: `${username}@example.invalid`,
      firstName: 'Synthetic', lastName: username, realmRoles: u.roles,
      credentials: [{ type: 'password', value: u.password, temporary: false }],
    })),
  }));
  const keytool = (...args) => docker('run', '--rm', '--network', 'none', '--user', '0', '-v', `${tls}:/tls`, '--entrypoint', 'keytool', IMAGE, ...args);
  keytool('-genkeypair', '-alias', 'e2e', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '2', '-storetype', 'PKCS12',
    '-keystore', '/tls/server.p12', '-storepass', storePassword, '-dname', `CN=${HOST}`, '-ext', `san=dns:${HOST}`);
  const pem = keytool('-exportcert', '-rfc', '-alias', 'e2e', '-keystore', '/tls/server.p12', '-storepass', storePassword);
  const envFile = join(dir, 'keycloak.env');
  writeFileSync(envFile, [
    'KC_BOOTSTRAP_ADMIN_USERNAME=e2e-admin', `KC_BOOTSTRAP_ADMIN_PASSWORD=${adminPassword}`,
    'KC_HTTPS_KEY_STORE_FILE=/tls/server.p12', `KC_HTTPS_KEY_STORE_PASSWORD=${storePassword}`, `KC_HOSTNAME=https://${HOST}`,
  ].join('\n'));
  const name = `childbex-114-e2e-${randomBytes(4).toString('hex')}`;
  docker('run', '-d', '--rm', '--name', name, '--label', 'childbex=114-e2e', '--env-file', envFile,
    '-p', `127.0.0.1:${port}:8443`, '-v', `${tls}:/tls:ro`, '-v', `${imports}:/opt/keycloak/data/import:ro`,
    '--user', '0', IMAGE, 'start-dev', '--import-realm', '--https-port=8443');
  const stop = () => { try { docker('rm', '-f', name); } catch { /* already gone */ } };
  const request = (method, path, { form, json, token } = {}) =>
    new Promise((done, fail) => {
      const payload = form ? new URLSearchParams(form).toString() : json === undefined ? undefined : JSON.stringify(json);
      const req = https.request({
        host: '127.0.0.1', port, path, method, ca: pem, servername: HOST, agent: false,
        headers: {
          host: HOST,
          ...(payload === undefined ? {} : { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'content-length': Buffer.byteLength(payload) }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => { let body = null; try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ } done({ status: res.statusCode, body }); });
      });
      req.on('error', fail);
      req.end(payload);
    });
  let keys;
  try {
    await until('Keycloak is ready', async () => {
      const r = await request('GET', '/realms/childbex/protocol/openid-connect/certs');
      keys = r.body.keys;
      return r.status === 200;
    }, 180);
    // The first sign-in page of a new container can take longer than the GUI waits.
    await request('GET', `/realms/childbex/protocol/openid-connect/auth?client_id=dashboard&response_type=code&scope=openid&code_challenge=${'x'.repeat(43)}&code_challenge_method=S256&redirect_uri=${encodeURIComponent(`${origins[0]}/`)}`);
  } catch (error) {
    stop();
    throw error;
  }
  const admin = async (method, path, json) => {
    const { body } = await request('POST', '/realms/master/protocol/openid-connect/token', {
      form: { grant_type: 'password', client_id: 'admin-cli', username: 'e2e-admin', password: adminPassword },
    });
    return request(method, `/admin/realms/childbex${path}`, { json, token: body.access_token });
  };
  return {
    name, port, users, stop,
    spki: createHash('sha256').update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64'),
    pause: () => docker('pause', name),
    unpause: () => docker('unpause', name),
    /** The sessions Keycloak itself holds for this user. */
    sessions: async (user) => (await admin('GET', `/users/${users[user].id}/sessions`)).body.length,
    /** An administrator ends every session of this user. */
    revoke: (user) => admin('POST', `/users/${users[user].id}/logout`),
    realm: async (change) => admin('PUT', '', { ...(await admin('GET', '')).body, ...change }),
    /** The claims of a token this Keycloak signed and that is still valid, else undefined. */
    claims: (token) => {
      try {
        const [h, p, s] = token.split('.');
        const header = JSON.parse(Buffer.from(h, 'base64url'));
        const jwk = keys.find((k) => k.kid === header.kid && k.use === 'sig');
        if (header.alg !== 'RS256' || !verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'))) return undefined;
        const claims = JSON.parse(Buffer.from(p, 'base64url'));
        return claims.iss === ISSUER && claims.exp * 1000 > Date.now() ? claims : undefined;
      } catch {
        return undefined;
      }
    },
  };
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

/** Serves one GUI build and the simulated API; `api` records every API request. */
const serve = async (root, port, keycloak) => {
  const api = [];
  /** `failWrites`: writes are answered 503, so their outcome stays open. */
  const state = { failWrites: false };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path.startsWith('/api/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const claims = keycloak().claims((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      const status = !claims ? 401 : state.failWrites && req.method !== 'GET' ? 503 : 200;
      api.push({ method: req.method, path, status, subject: claims?.sub, key: req.headers['idempotency-key'], body });
      res.writeHead(status, { 'content-type': 'application/json' }).end(claims ? '[]' : '{}');
      return;
    }
    const file = join(root, normalize(path));
    const content = extname(path) ? await readFile(file).catch(() => null) : null;
    if (extname(path) && !content && !path.endsWith('.html')) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'text/html' });
    res.end(content ?? (await readFile(join(root, 'index.html'))));
  });
  await new Promise((done, fail) => server.on('error', fail).listen(port, '127.0.0.1', done));
  return { api, state, close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }) };
};

/** `builds`: { name: { dir, port } }. Runs `work(env)` and removes everything again. */
export const withEnvironment = async (builds, work) => {
  const dir = mkdtempSync(join(tmpdir(), 'childbex-114-'));
  const servers = {};
  let keycloak;
  try {
    for (const [name, { dir: root, port }] of Object.entries(builds))
      servers[name] = { ...(await serve(resolve(root), port, () => keycloak)), origin: `http://localhost:${port}` };
    keycloak = await startKeycloak(dir, Object.values(servers).map((s) => s.origin));
    await work({
      keycloak, servers,
      chromeArgs: [
        `--host-resolver-rules=MAP ${HOST} 127.0.0.1:${keycloak.port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${keycloak.spki}`,
      ],
    });
  } finally {
    keycloak?.stop();
    for (const s of Object.values(servers)) await s.close();
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(500); }
    }
  }
};
