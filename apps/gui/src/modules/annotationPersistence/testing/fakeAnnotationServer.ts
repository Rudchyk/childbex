/**
 * Issue #81 Phase 81.3a, tests only: an in-memory stand-in for the
 * IMPLEMENTED annotation API (apps/be annotation routes and service, 81.2a–
 * 81.2c), reached through a fake `fetch`. Synthetic data only.
 *
 * It follows the backend's order of checks: authentication and role → path
 * and headers (400) → scope (uniform 404) → replay (before the freeze guard)
 * → freeze/lock (409 REVIEW_FROZEN / REVIEW_LOCKED) → ownership (404) →
 * purge (410) → image (404, IMAGE_BINDING_IMMUTABLE, IMAGE_NOT_ANNOTATABLE,
 * IMAGE_VERSION_MISMATCH, IMAGE_CHANGED) → representation (422) → identity
 * (422) → kind (409) → OCC (409 REVISION_CONFLICT with current) → commit.
 * Error bodies are `{ code, message, current? }`, as the routes send them.
 *
 * Not the backend: the PostgreSQL invariants, the #99 resolver and the
 * Keycloak middleware are proven in apps/be (81.2b–81.2d).
 */
import { validateRepresentation } from '../representation';
import { canonicalJson, isUuid } from '../util';
import type { FetchLike } from '../transport';

export const SOP_CLASS_CR = '1.2.840.10008.5.1.4.1.1.1';
export const ROOT = '1.2.826.0.1.3680043.10.9999.81.40';

const b64url = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** An unsigned, synthetic JWT carrying only `sub` (the fake server trusts it). */
export const fakeToken = (sub: string, variant = 0) =>
  `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ sub, v: variant })}.synthetic`;
const subOf = (token: string) => {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return (JSON.parse(atob(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), '='))) as { sub?: string }).sub;
  } catch {
    return undefined;
  }
};

export interface FakeImage {
  seriesId: string;
  sopInstanceUid: string;
  sopClassUid: string;
  rows: number;
  columns: number;
  numberOfFrames: number | null;
  fileSha256: string | null;
  broken: boolean;
}

export interface FakeRow {
  id: string;
  ownerId: string;
  projectId: string;
  seriesId: string;
  patientImageId: string;
  imageSha256: string;
  kind: string;
  revision: number;
  deleted: boolean;
  purged: boolean;
  representation: unknown;
  imageFingerprint: string;
  calibrationBasis: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Ledger {
  ownerId: string;
  projectId: string;
  seriesId: string;
  hash: string;
  status: 200 | 201;
  action: string;
  revisionAfter: number;
  resultDeleted: boolean;
}

export interface LoggedRequest {
  method: string;
  url: string;
  subject: string | undefined;
  idempotencyKey: string | null;
  ifMatch: string | null;
  body: string | undefined;
  /** What the server did: 'committed', 'replayed', 'refused', or a fault. */
  outcome: string;
}

/**
 * Faults for the next requests, consumed in order:
 * - failBeforeCommit: the request never arrives (network error);
 * - dropResponse: committed, then the response is lost (network error);
 * - http502AfterCommit: committed, then a proxy answers 502 (HTML);
 * - malformedAfterCommit: committed, then a 200 with a broken body;
 * - outcomeUnknown: 409 MUTATION_OUTCOME_UNKNOWN, nothing written;
 * - http500: 500, nothing written.
 */
export type Fault =
  | 'failBeforeCommit'
  | 'dropResponse'
  | 'http502AfterCommit'
  | 'malformedAfterCommit'
  | 'outcomeUnknown'
  | 'http500'
  | null;

export const createFakeAnnotationServer = () => {
  const scope = {
    projectId: crypto.randomUUID(),
    patientId: crypto.randomUUID(),
    studyId: crypto.randomUUID(),
    seriesId: crypto.randomUUID(),
  };
  const db = {
    projects: new Map<string, { archived: boolean }>([[scope.projectId, { archived: false }]]),
    projectSeries: new Set<string>([`${scope.projectId}|${scope.seriesId}`]),
    series: new Map<string, { patientId: string; studyId: string }>([
      [scope.seriesId, { patientId: scope.patientId, studyId: scope.studyId }],
    ]),
    patients: new Map<string, { trashed: boolean }>([[scope.patientId, { trashed: false }]]),
    images: new Map<string, FakeImage>(),
    rows: new Map<string, FakeRow>(),
    ledger: new Map<string, Ledger>(),
    frozen: false,
    locked: false,
  };
  const images = [1, 2].map((n) => {
    const id = crypto.randomUUID();
    const image: FakeImage = {
      seriesId: scope.seriesId,
      sopInstanceUid: `${ROOT}.3.${n}`,
      sopClassUid: SOP_CLASS_CR,
      rows: 256,
      columns: 256,
      numberOfFrames: null,
      fileSha256: String(n).repeat(64),
      broken: false,
    };
    db.images.set(id, image);
    return { id, ...image };
  });
  const roles = new Map<string, string[]>([
    ['synthetic-doctor-a', ['doctor']],
    ['synthetic-doctor-b', ['doctor']],
    ['synthetic-admin', ['admin']],
  ]);
  const log: LoggedRequest[] = [];
  const faults: Fault[] = [];
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 14) + ++clock * 1000).toISOString();

  type Res = { status: number; body: unknown };
  const res = (status: number, body: unknown): Res => ({ status, body });
  const err = (status: number, code: string, extra: Record<string, unknown> = {}) =>
    res(status, { code, message: code, ...extra });
  const NOT_FOUND = () => res(404, { code: 'NOT_FOUND', message: 'Not found.' });

  const view = (row: FakeRow) => ({
    id: row.id,
    revision: row.revision,
    deleted: row.deleted,
    purged: row.purged,
    patientImageId: row.patientImageId,
    imageSha256: row.imageSha256,
    imageFingerprint: row.imageFingerprint,
    calibrationBasis: row.calibrationBasis,
    representation: row.deleted ? null : row.representation,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
  const inScope = (p: string, pt: string, s: string, st?: string) => {
    const project = db.projects.get(p);
    const series = db.series.get(s);
    const patient = db.patients.get(pt);
    return (
      !!project &&
      !project.archived &&
      !!series &&
      !!patient &&
      !patient.trashed &&
      series.patientId === pt &&
      (st === undefined || series.studyId === st) &&
      db.projectSeries.has(`${p}|${s}`)
    );
  };
  const applied = (row: FakeRow, status: 200 | 201, action: string, replayed: boolean, revision = row.revision, deleted = row.deleted) =>
    res(status, { id: row.id, revision, deleted, action, replayed, current: view(row) });
  const record = (sub: string, p: string, s: string, row: FakeRow, key: string, hash: string, status: 200 | 201, action: string) => {
    db.ledger.set(`${row.id}|${key}`, {
      ownerId: sub,
      projectId: p,
      seriesId: s,
      hash,
      status,
      action,
      revisionAfter: row.revision,
      resultDeleted: row.deleted,
    });
    return applied(row, status, action, false);
  };
  const replay = (sub: string, p: string, s: string, id: string, key: string, hash: string): Res | null => {
    const prior = db.ledger.get(`${id}|${key}`);
    if (!prior) return null;
    if (prior.ownerId !== sub || prior.projectId !== p || prior.seriesId !== s) return NOT_FOUND();
    if (prior.hash !== hash) return err(422, 'MUTATION_ID_REUSED');
    const row = db.rows.get(id) as FakeRow;
    return applied(row, prior.status, prior.action, true, prior.revisionAfter, prior.resultDeleted);
  };

  const LIST = /^\/api\/v1\/projects\/([^/]+)\/patients\/([^/]+)\/series\/([^/]+)\/annotations$/;
  const WRITE = /^\/api\/v1\/projects\/([^/]+)\/patients\/([^/]+)\/studies\/([^/]+)\/series\/([^/]+)\/annotations\/([^/]+)$/;

  const handle = (method: string, url: string, headers: Record<string, string>, bodyText: string | undefined): Res => {
    const auth = headers.authorization;
    const sub = auth?.startsWith('Bearer ') ? subOf(auth.slice(7)) : undefined;
    if (!sub || server.revokedTokens.has(auth?.slice(7) ?? '')) return err(401, 'UNAUTHENTICATED');
    if (!roles.get(sub)?.some((r) => r === 'doctor' || r === 'principle')) return err(403, 'FORBIDDEN');
    const list = LIST.exec(url);
    if (list && method === 'GET') {
      const [, p, pt, s] = list;
      if (!inScope(p, pt, s)) return NOT_FOUND();
      const items = [...db.rows.values()]
        .filter((r) => r.ownerId === sub && r.projectId === p && r.seriesId === s && !r.deleted)
        .map((r) => ({ ...view(r), imageChanged: db.images.get(r.patientImageId)?.fileSha256 !== r.imageSha256 }));
      return res(200, { items });
    }
    const write = WRITE.exec(url);
    if (!write || (method !== 'PUT' && method !== 'DELETE')) return NOT_FOUND();
    const [, p, pt, st, s, id] = write;
    if (![p, pt, st, s, id].every(isUuid)) return res(400, { errors: [{ name: 'params' }] });
    const key = headers['idempotency-key'];
    const match = /^"(0|[1-9]\d{0,8})"$/.exec(headers['if-match'] ?? '');
    const expected = match ? Number(match[1]) : null;
    if (!isUuid(key) || expected === null || (method === 'DELETE' && expected < 1)) return err(400, 'INVALID_REQUEST');
    let body: Record<string, unknown> = {};
    if (method === 'PUT') {
      try {
        body = JSON.parse(bodyText ?? '');
      } catch {
        return err(400, 'INVALID_REQUEST');
      }
      const keys = Object.keys(body);
      if (
        !keys.every((k) => ['patientImageId', 'imageSha256', 'imageFingerprint', 'calibrationBasis', 'representation'].includes(k)) ||
        !isUuid(body.patientImageId) ||
        !/^[0-9a-f]{64}$/.test(String(body.imageSha256)) ||
        !/^v1:[0-9a-f]{64}$/.test(String(body.imageFingerprint)) ||
        !('representation' in body)
      )
        return err(400, 'INVALID_REQUEST');
    }
    if (!inScope(p, pt, s, st)) return NOT_FOUND();
    const hash = canonicalJson(
      method === 'PUT'
        ? { op: 'put', expectedRevision: expected, ...body, calibrationBasis: body.calibrationBasis ?? null }
        : { op: 'delete', expectedRevision: expected }
    );
    const early = replay(sub, p, s, id, key, hash);
    if (early) return early;
    if (db.frozen) return err(409, 'REVIEW_FROZEN');
    if (db.locked) return err(409, 'REVIEW_LOCKED');
    const existing = db.rows.get(id);
    const row = existing && existing.ownerId === sub && existing.projectId === p && existing.seriesId === s ? existing : undefined;
    if (method === 'DELETE') {
      if (!row) return NOT_FOUND();
      if (row.revision !== expected) return err(409, 'REVISION_CONFLICT', { current: view(row) });
      if (row.deleted) return record(sub, p, s, row, key, hash, 200, 'unchanged');
      Object.assign(row, { revision: row.revision + 1, deleted: true, updatedAt: now() });
      return record(sub, p, s, row, key, hash, 200, 'deleted');
    }
    if (existing && !row) return NOT_FOUND();
    if (!row && expected !== 0) return NOT_FOUND();
    if (row?.purged) return err(410, 'ANNOTATION_PURGED');
    const image = db.images.get(body.patientImageId as string);
    if (!image || image.seriesId !== s) return NOT_FOUND();
    if (row && row.patientImageId !== body.patientImageId) return err(409, 'IMAGE_BINDING_IMMUTABLE');
    if (image.broken || !image.fileSha256 || (image.numberOfFrames !== null && image.numberOfFrames !== 1))
      return err(422, 'IMAGE_NOT_ANNOTATABLE');
    if (body.imageSha256 !== image.fileSha256) return err(409, 'IMAGE_VERSION_MISMATCH');
    if (row && row.imageSha256 !== image.fileSha256) return err(409, 'IMAGE_CHANGED');
    const valid = validateRepresentation(body.representation, image);
    if (!valid.ok) return err(422, `INVALID_ANNOTATION:${valid.code}`);
    const rep = valid.value;
    if (rep.image.sopInstanceUid !== image.sopInstanceUid || rep.image.sopClassUid !== image.sopClassUid)
      return err(422, 'IMAGE_IDENTITY_MISMATCH');
    if (row && row.kind !== rep.kind) return err(409, 'ANNOTATION_KIND_IMMUTABLE');
    const at = now();
    if (!row) {
      const created: FakeRow = {
        id,
        ownerId: sub,
        projectId: p,
        seriesId: s,
        patientImageId: body.patientImageId as string,
        imageSha256: image.fileSha256,
        kind: rep.kind,
        revision: 1,
        deleted: false,
        purged: false,
        representation: JSON.parse(JSON.stringify(rep)),
        imageFingerprint: body.imageFingerprint as string,
        calibrationBasis: (body.calibrationBasis as string | null | undefined) ?? null,
        createdAt: at,
        updatedAt: at,
      };
      db.rows.set(id, created);
      return record(sub, p, s, created, key, hash, 201, 'created');
    }
    if (row.revision !== expected) return err(409, 'REVISION_CONFLICT', { current: view(row) });
    const calibrationBasis = (body.calibrationBasis as string | null | undefined) ?? null;
    // As the backend: "unchanged" also compares the calibration basis.
    if (
      !row.deleted &&
      canonicalJson(row.representation) === canonicalJson(rep) &&
      row.imageFingerprint === body.imageFingerprint &&
      row.calibrationBasis === calibrationBasis
    )
      return record(sub, p, s, row, key, hash, 200, 'unchanged');
    const action = row.deleted ? 'restored' : 'updated';
    Object.assign(row, {
      revision: row.revision + 1,
      deleted: false,
      representation: JSON.parse(JSON.stringify(rep)),
      imageFingerprint: body.imageFingerprint,
      calibrationBasis,
      updatedAt: at,
    });
    return record(sub, p, s, row, key, hash, 200, action);
  };

  const server = {
    scope,
    db,
    images,
    roles,
    log,
    faults,
    revokedTokens: new Set<string>(),
    /** Awaited before each request is handled (tests hold requests to order responses). */
    beforeHandle: null as null | ((request: LoggedRequest) => Promise<void> | void),
    /** Awaited after a request was handled, before its response is delivered. */
    beforeRespond: null as null | ((request: LoggedRequest) => Promise<void> | void),
    fetch: (async (url, init) => {
      const headers = Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v]));
      const entry: LoggedRequest = {
        method: init.method,
        url,
        subject: headers.authorization?.startsWith('Bearer ') ? subOf(headers.authorization.slice(7)) : undefined,
        idempotencyKey: headers['idempotency-key'] ?? null,
        ifMatch: headers['if-match'] ?? null,
        body: init.body,
        outcome: '',
      };
      log.push(entry);
      if (server.beforeHandle) await server.beforeHandle(entry);
      const fault = faults.shift() ?? null;
      if (fault === 'failBeforeCommit') {
        entry.outcome = fault;
        throw new TypeError('Failed to fetch');
      }
      if (fault === 'outcomeUnknown' || fault === 'http500') {
        entry.outcome = fault;
        const r = fault === 'outcomeUnknown' ? err(409, 'MUTATION_OUTCOME_UNKNOWN') : res(500, { message: 'Internal error' });
        return { status: r.status, text: async () => JSON.stringify(r.body) };
      }
      const result = handle(init.method, url, headers, init.body);
      const body = result.body as { replayed?: boolean } | undefined;
      entry.outcome = result.status < 300 ? (body?.replayed ? 'replayed' : 'committed') : `refused:${result.status}`;
      if (server.beforeRespond) await server.beforeRespond(entry);
      if (fault === 'dropResponse') throw new TypeError('Failed to fetch');
      if (fault === 'http502AfterCommit') return { status: 502, text: async () => '<html>Bad Gateway</html>' };
      if (fault === 'malformedAfterCommit') return { status: 200, text: async () => '{"id":' };
      return { status: result.status, text: async () => JSON.stringify(result.body) };
    }) as FetchLike,
    /** Another tab or device of the same user writes directly (synthetic). */
    writeAs(sub: string, id: string, expected: number, representation: unknown, image = images[0], fingerprint = FP) {
      const key = crypto.randomUUID();
      return handle(
        'PUT',
        `/api/v1/projects/${scope.projectId}/patients/${scope.patientId}/studies/${scope.studyId}/series/${scope.seriesId}/annotations/${id}`,
        { authorization: `Bearer ${fakeToken(sub)}`, 'idempotency-key': key, 'if-match': `"${expected}"` },
        JSON.stringify({ patientImageId: image.id, imageSha256: image.fileSha256, imageFingerprint: fingerprint, representation })
      );
    },
    deleteAs(sub: string, id: string, expected: number) {
      return handle(
        'DELETE',
        `/api/v1/projects/${scope.projectId}/patients/${scope.patientId}/studies/${scope.studyId}/series/${scope.seriesId}/annotations/${id}`,
        { authorization: `Bearer ${fakeToken(sub)}`, 'idempotency-key': crypto.randomUUID(), 'if-match': `"${expected}"` },
        undefined
      );
    },
    /** Write requests that reached the server (in order). */
    writes: () => log.filter((r) => r.method !== 'GET'),
    /** Committed (non-replayed) write requests. */
    commits: () => log.filter((r) => r.outcome === 'committed' && r.method !== 'GET'),
  };
  return server;
};

export const FP = `v1:${'a'.repeat(64)}`;

/** A synthetic v1 ruler on `sop`. */
export const ruler = (sop: string, expression = '{length}', over: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const,
  kind: 'ruler' as const,
  image: { sopInstanceUid: sop, sopClassUid: SOP_CLASS_CR, frame: null },
  geometry: { points: [[10.5, 20.25], [100.125, 80]] as [[number, number], [number, number]] },
  label: { expression, position: null },
  style: { colour: '#ffff80' },
  ...over,
});
