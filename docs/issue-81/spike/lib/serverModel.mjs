// Issue #81 spike: an in-memory REFERENCE MODEL of the proposed annotation
// API semantics (DESIGN-81.md §5–§7, §10). Not a server, no database: it makes
// the proposed rules executable so they can be tested before any schema or
// route exists. Pure ES module (browser and Node).
//
// Phase 81.1.1 (architecture hardening) rules, by review finding:
// - F1 content version: every annotation is bound, immutably, to the SHA-256
//   of the DICOM file it was drawn on (`imageSha256`, the catalog's
//   PatientImage.fileSha256). Create, update and restore must name it and it
//   must equal both the image's CURRENT file hash and the row's bound hash;
//   otherwise 409 IMAGE_VERSION_MISMATCH / IMAGE_CHANGED. The SOP Instance UID
//   alone is never treated as the content version.
// - F2 replay: a 2xx body states what THIS request applied (`revision`,
//   `deleted`, `action`), and separately `current` (the row now). A replay
//   answers the recorded applied outcome and the current row: never the
//   current revision as if it were this request's.
// - F5 invariants: identity fields are immutable (non-writable, as a trigger
//   would enforce); revision and ledger change in one step; checkInvariants()
//   verifies the history chain; tombstones and the separately authorized
//   retention purge are modelled (purge()).
// - F6 uniform 404: an id or a mutation key that is not the caller's, in this
//   scope, answers exactly { code: 'NOT_FOUND' } whatever the reason (foreign
//   owner, other project/Series, unknown id, trashed patient), replay paths
//   included. resolveScope() stands in for the #99 project resolver.
// Unchanged from Phase 81.1: own annotations only; revision OCC (create =
// expected 0); tombstones, restore of the same id, no resurrection by create;
// (annotationId, mutationId) idempotency; archived project read-only; global
// maintenance freeze blocks writes (replays still answer); project dataset
// freeze allowed by default (OD-7, PENDING).
import { validateRecord, isUuid, isSha256 } from './codec.mjs';
import { sha256Hex } from './apiContract.mjs';

const FINGERPRINT = /^v1:[0-9a-f]{64}$/;
const ROLES = ['doctor', 'principle'];
const IDENTITY = ['id', 'ownerId', 'projectId', 'seriesId', 'patientImageId', 'imageSha256', 'createdAt'];

const res = (status, body) => ({ status, body });
const err = (status, code) => res(status, { code });
const NOT_FOUND = () => err(404, 'NOT_FOUND');
const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

export { NOT_COMMITTED_CODES } from './apiContract.mjs';

export function createServerModel(options = {}) {
  const config = { projectFreezeBlocksAnnotations: false, roles: ROLES, geometry: undefined, ...options };
  const db = {
    projects: new Map(), // id -> { status: 'ACTIVE'|'ARCHIVED', datasetFrozen }
    projectSeries: new Set(), // `${projectId}|${seriesId}`
    series: new Map(), // id -> { patientId }
    patients: new Map(), // id -> { trashed }
    images: new Map(), // id -> { seriesId, sopInstanceUid, sopClassUid, rows, columns, numberOfFrames, fileSha256, broken }
    maintenanceFrozen: false,
    annotations: new Map(), // id -> row (identity fields non-writable)
    history: [], // append-only, one entry per committed change (and per purge)
    mutations: new Map(), // `${id}|${mutationId}` -> ledger entry (no representation)
  };
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString();

  const authorize = (ctx) => {
    if (!ctx || typeof ctx.sub !== 'string' || !ctx.sub) return err(401, 'UNAUTHENTICATED');
    if (!ctx.roles?.some((r) => config.roles.includes(r))) return err(403, 'FORBIDDEN');
    return null;
  };
  /**
   * Stand-in for the #99 project resolver (project ∋ Series, Series ∋
   * patient, patient not trashed). 81.2 must call #99's resolver, not a copy.
   */
  const resolveScope = (scope) => {
    const { projectId, patientId, seriesId } = scope ?? {};
    const project = db.projects.get(projectId);
    const series = db.series.get(seriesId);
    const patient = db.patients.get(patientId);
    if (!project || !series || !patient || patient.trashed || series.patientId !== patientId ||
      !db.projectSeries.has(`${projectId}|${seriesId}`)) return null;
    return { project };
  };
  /** The caller's own row in this scope, or nothing (never says why). */
  const ownRow = (ctx, scope, id) => {
    const row = db.annotations.get(id);
    return row && row.ownerId === ctx.sub && row.projectId === scope.projectId && row.seriesId === scope.seriesId ? row : null;
  };
  const writeGate = (project) => {
    if (project.status === 'ARCHIVED') return err(409, 'PROJECT_ARCHIVED');
    if (db.maintenanceFrozen) return err(409, 'MAINTENANCE_FROZEN');
    if (config.projectFreezeBlocksAnnotations && project.datasetFrozen) return err(409, 'PROJECT_FROZEN');
    return null;
  };
  const view = (row) => ({
    id: row.id, revision: row.revision, deleted: row.deleted, purged: row.purged, patientImageId: row.patientImageId,
    imageSha256: row.imageSha256, imageFingerprint: row.imageFingerprint,
    representation: row.deleted ? null : row.rep, createdAt: row.createdAt, updatedAt: row.updatedAt,
  });
  /** 2xx body: what this request applied, and the row now. */
  const outcome = (row, applied, replayed) => ({ id: row.id, ...applied, replayed, current: view(row) });

  /**
   * Replay of (id, mutationId). The key is the caller's only if the ledger
   * entry is theirs AND in this scope; otherwise the same 404 as any unknown id.
   */
  const replay = (ctx, scope, id, mutationId, request) => {
    const prior = db.mutations.get(`${id}|${mutationId}`);
    if (!prior) return null;
    if (prior.ownerId !== ctx.sub || prior.projectId !== scope.projectId || prior.seriesId !== scope.seriesId) return NOT_FOUND();
    if (prior.hash !== sha256Hex(canonical(request))) return err(422, 'MUTATION_ID_REUSED');
    return res(prior.status, outcome(db.annotations.get(id), prior.applied, true));
  };
  /** One step: the row change, its history entry and its ledger entry (DESIGN §6 transaction). */
  const commit = (ctx, scope, row, mutationId, request, status, action, before) => {
    const applied = { revision: row.revision, deleted: row.deleted, action };
    if (action !== 'unchanged') {
      db.history.push(Object.freeze({ annotationId: row.id, action, revisionBefore: before, revisionAfter: row.revision, mutationId, actorId: ctx.sub, at: row.updatedAt }));
    }
    db.mutations.set(`${row.id}|${mutationId}`, Object.freeze({
      ownerId: ctx.sub, projectId: scope.projectId, seriesId: scope.seriesId, hash: sha256Hex(canonical(request)), // the digest only, never the request
      status, applied: Object.freeze(applied),
    }));
    return res(status, outcome(row, applied, false));
  };
  const newRow = (fields) => {
    const row = {};
    for (const k of IDENTITY) Object.defineProperty(row, k, { value: fields[k], enumerable: true, writable: false, configurable: false });
    for (const [k, v] of Object.entries(fields)) if (!IDENTITY.includes(k)) row[k] = v;
    return Object.seal(row);
  };

  const api = {
    db,
    /** Test seeding only (a database restore): re-creates a row with its identity fields immutable. */
    importRow(fields) {
      const row = newRow({ deletedAt: null, purged: false, purgedAt: null, ...fields });
      db.annotations.set(row.id, row);
      return row;
    },
    /** Own, live annotations of a Series in a project. */
    list(ctx, scope) {
      const denied = authorize(ctx);
      if (denied) return denied;
      if (!resolveScope(scope)) return NOT_FOUND();
      const items = [...db.annotations.values()]
        .filter((r) => r.ownerId === ctx.sub && r.projectId === scope.projectId && r.seriesId === scope.seriesId && !r.deleted)
        // The file the annotation is bound to is no longer the image's file.
        .map((r) => ({ ...view(r), imageChanged: db.images.get(r.patientImageId)?.fileSha256 !== r.imageSha256 }));
      return res(200, { items });
    },
    /** One own annotation, tombstones included (reconciliation). */
    get(ctx, scope, id) {
      const denied = authorize(ctx);
      if (denied) return denied;
      if (!resolveScope(scope)) return NOT_FOUND();
      const row = ownRow(ctx, scope, id);
      return row ? res(200, view(row)) : NOT_FOUND();
    },
    /** Create (expectedRevision 0), update, or restore a tombstone. */
    put(ctx, scope, request) {
      const denied = authorize(ctx);
      if (denied) return denied;
      const { id, mutationId, expectedRevision, patientImageId, representation: rep, imageFingerprint, imageSha256 } = request ?? {};
      if (!isUuid(id) || !isUuid(mutationId) || !Number.isInteger(expectedRevision) || expectedRevision < 0 ||
        !isUuid(patientImageId) || !FINGERPRINT.test(imageFingerprint ?? '') || !isSha256(imageSha256)) return err(400, 'INVALID_REQUEST');
      const s = resolveScope(scope);
      if (!s) return NOT_FOUND();
      const replayed = replay(ctx, scope, id, mutationId, { op: 'put', request });
      if (replayed) return replayed;
      const existing = db.annotations.get(id);
      const row = ownRow(ctx, scope, id);
      if (existing && !row) return NOT_FOUND(); // another user's id, or this user's id in another scope
      if (!row && expectedRevision !== 0) return NOT_FOUND();
      const gate = writeGate(s.project);
      if (gate) return gate;
      if (row?.purged) return err(410, 'ANNOTATION_PURGED');
      const image = db.images.get(patientImageId);
      if (!image || image.seriesId !== scope.seriesId) return NOT_FOUND();
      if (row && row.patientImageId !== patientImageId) return err(409, 'IMAGE_BINDING_IMMUTABLE');
      // The image's identity must be complete and single-frame (fail closed).
      if (image.broken || !image.sopInstanceUid || !image.sopClassUid || !image.rows || !image.columns || !isSha256(image.fileSha256) ||
        (image.numberOfFrames !== null && image.numberOfFrames !== 1)) return err(422, 'IMAGE_NOT_ANNOTATABLE');
      // F1: the content version the client drew on is the file stored now…
      if (imageSha256 !== image.fileSha256) return err(409, 'IMAGE_VERSION_MISMATCH');
      // …and the one this annotation is bound to (an edit or restore of an
      // annotation drawn on a since-replaced file is refused, never rebound).
      if (row && row.imageSha256 !== image.fileSha256) return err(409, 'IMAGE_CHANGED');
      const valid = validateRecord(rep, image, config.geometry ? { geometry: config.geometry } : undefined);
      if (!valid.ok) return err(422, `INVALID_ANNOTATION:${valid.code}`);
      if (rep.image.sopInstanceUid !== image.sopInstanceUid || rep.image.sopClassUid !== image.sopClassUid) {
        return err(422, 'IMAGE_IDENTITY_MISMATCH');
      }
      const request2 = { op: 'put', request };
      const at = now();
      if (!row) {
        const created = newRow({
          id, ownerId: ctx.sub, projectId: scope.projectId, seriesId: scope.seriesId, patientImageId, imageSha256,
          createdAt: at, revision: 1, deleted: false, purged: false, rep, imageFingerprint, updatedAt: at, deletedAt: null, purgedAt: null,
        });
        db.annotations.set(id, created);
        return commit(ctx, scope, created, mutationId, request2, 201, 'created', 0);
      }
      if (row.revision !== expectedRevision) return res(409, { code: 'REVISION_CONFLICT', current: view(row) });
      if (!row.deleted && canonical(row.rep) === canonical(rep) && row.imageFingerprint === imageFingerprint) {
        return commit(ctx, scope, row, mutationId, request2, 200, 'unchanged', row.revision);
      }
      const before = row.revision;
      const action = row.deleted ? 'restored' : 'updated';
      Object.assign(row, { revision: before + 1, deleted: false, rep, imageFingerprint, updatedAt: at, deletedAt: null });
      return commit(ctx, scope, row, mutationId, request2, 200, action, before);
    },
    /** Tombstone (never a hard delete through the API). */
    remove(ctx, scope, request) {
      const denied = authorize(ctx);
      if (denied) return denied;
      const { id, mutationId, expectedRevision } = request ?? {};
      if (!isUuid(id) || !isUuid(mutationId) || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
        return err(400, 'INVALID_REQUEST');
      }
      const s = resolveScope(scope);
      if (!s) return NOT_FOUND();
      const replayed = replay(ctx, scope, id, mutationId, { op: 'delete', request });
      if (replayed) return replayed;
      const row = ownRow(ctx, scope, id);
      if (!row) return NOT_FOUND();
      const gate = writeGate(s.project);
      if (gate) return gate;
      if (row.revision !== expectedRevision) return res(409, { code: 'REVISION_CONFLICT', current: view(row) });
      const request2 = { op: 'delete', request };
      if (row.deleted) return commit(ctx, scope, row, mutationId, request2, 200, 'unchanged', row.revision);
      const before = row.revision;
      const at = now();
      Object.assign(row, { revision: before + 1, deleted: true, updatedAt: at, deletedAt: at });
      return commit(ctx, scope, row, mutationId, request2, 200, 'deleted', before);
    },
    /**
     * Retention purge (OD-9, PENDING; DESIGN §10.3). Not an API route: a
     * separately authorized maintenance job. Clears the representation of
     * tombstones deleted before `before`; keeps the tombstone, its identity,
     * revision, history and ledger. Refused without an authorization record.
     */
    purge({ before, authorization } = {}) {
      if (!authorization?.approvedBy || !authorization?.reference) return { status: 403, code: 'PURGE_NOT_AUTHORIZED', purged: 0 };
      if (db.maintenanceFrozen) return { status: 409, code: 'MAINTENANCE_FROZEN', purged: 0 };
      let purged = 0;
      for (const row of db.annotations.values()) {
        if (!row.deleted || row.purged || !(row.deletedAt < before)) continue;
        const at = now();
        Object.assign(row, { rep: null, purged: true, purgedAt: at, updatedAt: at });
        db.history.push(Object.freeze({ annotationId: row.id, action: 'purged', revisionBefore: row.revision, revisionAfter: row.revision, mutationId: null, actorId: `system:purge:${authorization.reference}`, at }));
        purged += 1;
      }
      return { status: 200, purged };
    },
  };
  return api;
}

/**
 * The invariants 81.2 must enforce in PostgreSQL (DESIGN §6.2), checked over
 * the model's state. Returns the violations (empty when consistent).
 */
export function checkInvariants(db) {
  const problems = [];
  for (const row of db.annotations.values()) {
    for (const k of IDENTITY) {
      const d = Object.getOwnPropertyDescriptor(row, k);
      if (!d || d.writable) problems.push(`${row.id}: identity field ${k} is writable`);
    }
    const h = db.history.filter((e) => e.annotationId === row.id);
    if (h[0]?.action !== 'created' || h[0].revisionBefore !== 0 || h[0].revisionAfter !== 1) problems.push(`${row.id}: history does not start with created 0→1`);
    for (let i = 1; i < h.length; i++) {
      if (h[i].revisionBefore !== h[i - 1].revisionAfter) problems.push(`${row.id}: history gap at ${i}`);
      const step = h[i].revisionAfter - h[i].revisionBefore;
      if (h[i].action === 'purged' ? step !== 0 : step !== 1) problems.push(`${row.id}: revision step ${step} for ${h[i].action}`);
    }
    if (h.at(-1)?.revisionAfter !== row.revision) problems.push(`${row.id}: revision ${row.revision} ≠ last history ${h.at(-1)?.revisionAfter}`);
    const lastChange = h.filter((e) => e.action !== 'purged').at(-1)?.action;
    if (row.deleted !== (lastChange === 'deleted')) problems.push(`${row.id}: deleted flag ≠ last action ${lastChange}`);
    if (row.deleted !== (row.deletedAt !== null)) problems.push(`${row.id}: deleted ≠ deletedAt`);
    if (row.purged && (!row.deleted || row.rep !== null || row.purgedAt === null)) problems.push(`${row.id}: purge without tombstone`);
    if (!row.purged && row.rep === null) problems.push(`${row.id}: representation missing without purge`);
    for (const e of h) {
      if (e.mutationId === null) continue;
      const l = db.mutations.get(`${row.id}|${e.mutationId}`);
      if (!l || l.applied.revision !== e.revisionAfter || l.ownerId !== row.ownerId) problems.push(`${row.id}: history ${e.mutationId} without matching ledger entry`);
    }
  }
  for (const [key, l] of db.mutations) {
    const [id] = key.split('|');
    const row = db.annotations.get(id);
    if (!row || l.ownerId !== row.ownerId || l.projectId !== row.projectId || l.seriesId !== row.seriesId) problems.push(`${key}: ledger entry outside its row's owner/scope`);
    if (l.applied.revision > row?.revision) problems.push(`${key}: ledger revision ahead of row`);
    if ('representation' in l || 'response' in l) problems.push(`${key}: ledger stores content`);
  }
  return problems;
}
