// Issue #81 Phase 81.1 spike: an in-memory REFERENCE MODEL of the proposed
// annotation API semantics (DESIGN-81.md §5–§6). Not a server, no database:
// it makes the proposed rules executable so they can be tested before any
// schema or route exists. Pure ES module (browser and Node).
//
// Rules it encodes:
// - author = authenticated subject only; own annotations only (MVP);
// - every read/write checks project ↔ Series membership, Series ↔ patient,
//   image ↔ Series, and the image's own identity (SOP UIDs, single frame,
//   rows/columns, file hash present); unknown or foreign scope → 404;
// - an annotation never moves: its project, Series and image are fixed;
// - revision-based OCC on every write (create = expected revision 0);
// - delete leaves a tombstone (revision + 1); undo of a delete restores it
//   (same id, expected = tombstone revision); no resurrection by "create";
// - (annotationId, mutationId) is idempotent: a retried request returns the
//   recorded outcome (unknown-commit reconciliation); reuse with a different
//   request is refused;
// - archived project → read-only; global maintenance freeze → no writes;
//   project dataset freeze → writes allowed (owner decision OD-7, default);
// - trashed patient → not found.
import { validateRecord } from './codec.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FINGERPRINT = /^v1:[0-9a-f]{64}$/;
const ROLES = ['doctor', 'principle'];

const res = (status, body) => ({ status, body });
const err = (status, code) => res(status, { code });
const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

export function createServerModel(options = {}) {
  const config = { projectFreezeBlocksAnnotations: false, roles: ROLES, ...options };
  const db = {
    projects: new Map(), // id -> { status: 'ACTIVE'|'ARCHIVED', datasetFrozen }
    projectSeries: new Set(), // `${projectId}|${seriesId}`
    series: new Map(), // id -> { patientId }
    patients: new Map(), // id -> { trashed }
    images: new Map(), // id -> { seriesId, sopInstanceUid, sopClassUid, rows, columns, numberOfFrames, fileSha256, broken }
    maintenanceFrozen: false,
    annotations: new Map(), // id -> row
    history: [], // append-only
    mutations: new Map(), // `${id}|${mutationId}` -> { ownerId, hash, response }
  };
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString();

  const authorize = (ctx) => {
    if (!ctx || typeof ctx.sub !== 'string' || !ctx.sub) return err(401, 'UNAUTHENTICATED');
    if (!ctx.roles?.some((r) => config.roles.includes(r))) return err(403, 'FORBIDDEN');
    return null;
  };
  /** The scope exists, is consistent and visible; otherwise the same 404. */
  const scopeOf = ({ projectId, patientId, seriesId }) => {
    const project = db.projects.get(projectId);
    const series = db.series.get(seriesId);
    const patient = db.patients.get(patientId);
    if (!project || !series || !patient || patient.trashed || series.patientId !== patientId ||
      !db.projectSeries.has(`${projectId}|${seriesId}`)) return null;
    return { project };
  };
  const writeGate = (project) => {
    if (project.status === 'ARCHIVED') return err(409, 'PROJECT_ARCHIVED');
    if (db.maintenanceFrozen) return err(409, 'MAINTENANCE_FROZEN');
    if (config.projectFreezeBlocksAnnotations && project.datasetFrozen) return err(409, 'PROJECT_FROZEN');
    return null;
  };
  const view = (row) => ({
    id: row.id, revision: row.revision, deleted: row.deleted, patientImageId: row.patientImageId,
    representation: row.deleted ? null : row.rep, imageFingerprint: row.imageFingerprint,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  });
  /** Replays the recorded outcome of (id, mutationId), if any. */
  const replay = (ctx, id, mutationId, request) => {
    const prior = db.mutations.get(`${id}|${mutationId}`);
    if (!prior) return null;
    if (prior.ownerId !== ctx.sub) return err(404, 'NOT_FOUND');
    if (prior.hash !== canonical(request)) return err(422, 'MUTATION_ID_REUSED');
    return { ...prior.response, replayed: true };
  };
  const record = (ctx, id, mutationId, request, response) => {
    db.mutations.set(`${id}|${mutationId}`, { ownerId: ctx.sub, hash: canonical(request), response });
    return response;
  };
  const appendHistory = (row, action, before, mutationId, actor) =>
    db.history.push(Object.freeze({ annotationId: row.id, action, revisionBefore: before, revisionAfter: row.revision, mutationId, actorId: actor, at: row.updatedAt }));

  const api = {
    db,
    /** Own, live annotations of a Series in a project. */
    list(ctx, scope) {
      const denied = authorize(ctx);
      if (denied) return denied;
      if (!scopeOf(scope)) return err(404, 'NOT_FOUND');
      const items = [...db.annotations.values()]
        .filter((r) => r.ownerId === ctx.sub && r.projectId === scope.projectId && r.seriesId === scope.seriesId && !r.deleted)
        // The image file may have changed since: reported, never silently restored.
        .map((r) => ({ ...view(r), imageChanged: db.images.get(r.patientImageId)?.fileSha256 !== r.imageFileSha256 }));
      return res(200, { items });
    },
    /** One own annotation, tombstones included (reconciliation). */
    get(ctx, scope, id) {
      const denied = authorize(ctx);
      if (denied) return denied;
      const row = db.annotations.get(id);
      if (!scopeOf(scope) || !row || row.ownerId !== ctx.sub || row.projectId !== scope.projectId || row.seriesId !== scope.seriesId) {
        return err(404, 'NOT_FOUND');
      }
      return res(200, view(row));
    },
    /** Create (expectedRevision 0), update, or restore a tombstone. */
    put(ctx, scope, request) {
      const denied = authorize(ctx);
      if (denied) return denied;
      const { id, mutationId, expectedRevision, patientImageId, representation: rep, imageFingerprint } = request ?? {};
      if (!UUID.test(id ?? '') || !UUID.test(mutationId ?? '') || !Number.isInteger(expectedRevision) || expectedRevision < 0 ||
        !FINGERPRINT.test(imageFingerprint ?? '')) return err(400, 'INVALID_REQUEST');
      const s = scopeOf(scope);
      if (!s) return err(404, 'NOT_FOUND');
      const replayed = replay(ctx, id, mutationId, { op: 'put', scope, request });
      if (replayed) return replayed;
      const gate = writeGate(s.project);
      if (gate) return gate;
      const image = db.images.get(patientImageId);
      if (!image || image.seriesId !== scope.seriesId) return err(404, 'NOT_FOUND');
      // The image's identity must be complete and single-frame (fail closed).
      if (image.broken || !image.sopInstanceUid || !image.sopClassUid || !image.rows || !image.columns || !image.fileSha256 ||
        (image.numberOfFrames !== null && image.numberOfFrames !== 1)) return err(422, 'IMAGE_NOT_ANNOTATABLE');
      const valid = validateRecord(rep, image);
      if (!valid.ok) return err(422, `INVALID_ANNOTATION:${valid.code}`);
      if (rep.image.sopInstanceUid !== image.sopInstanceUid || rep.image.sopClassUid !== image.sopClassUid) {
        return err(422, 'IMAGE_IDENTITY_MISMATCH');
      }
      const row = db.annotations.get(id);
      const at = now();
      if (!row) {
        if (expectedRevision !== 0) return err(409, 'REVISION_CONFLICT');
        const created = {
          id, ownerId: ctx.sub, projectId: scope.projectId, seriesId: scope.seriesId, patientImageId,
          revision: 1, deleted: false, rep, imageFingerprint, imageFileSha256: image.fileSha256,
          createdAt: at, updatedAt: at,
        };
        db.annotations.set(id, created);
        appendHistory(created, 'created', 0, mutationId, ctx.sub);
        return record(ctx, id, mutationId, { op: 'put', scope, request }, res(201, view(created)));
      }
      if (row.ownerId !== ctx.sub) return err(409, 'ID_UNAVAILABLE');
      if (row.projectId !== scope.projectId || row.seriesId !== scope.seriesId || row.patientImageId !== patientImageId) {
        return err(409, 'SCOPE_MISMATCH');
      }
      if (row.revision !== expectedRevision) {
        return res(409, { code: 'REVISION_CONFLICT', current: view(row) });
      }
      if (!row.deleted && canonical(row.rep) === canonical(rep) && row.imageFingerprint === imageFingerprint) {
        return record(ctx, id, mutationId, { op: 'put', scope, request }, res(200, view(row)));
      }
      const before = row.revision;
      const action = row.deleted ? 'restored' : 'updated';
      Object.assign(row, { revision: before + 1, deleted: false, rep, imageFingerprint, updatedAt: at });
      appendHistory(row, action, before, mutationId, ctx.sub);
      return record(ctx, id, mutationId, { op: 'put', scope, request }, res(200, view(row)));
    },
    /** Tombstone (never a hard delete through the API). */
    remove(ctx, scope, request) {
      const denied = authorize(ctx);
      if (denied) return denied;
      const { id, mutationId, expectedRevision } = request ?? {};
      if (!UUID.test(id ?? '') || !UUID.test(mutationId ?? '') || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
        return err(400, 'INVALID_REQUEST');
      }
      const s = scopeOf(scope);
      if (!s) return err(404, 'NOT_FOUND');
      const replayed = replay(ctx, id, mutationId, { op: 'delete', scope, request });
      if (replayed) return replayed;
      const gate = writeGate(s.project);
      if (gate) return gate;
      const row = db.annotations.get(id);
      if (!row || row.ownerId !== ctx.sub || row.projectId !== scope.projectId || row.seriesId !== scope.seriesId) {
        return err(404, 'NOT_FOUND');
      }
      if (row.revision !== expectedRevision) return res(409, { code: 'REVISION_CONFLICT', current: view(row) });
      if (row.deleted) return record(ctx, id, mutationId, { op: 'delete', scope, request }, res(200, view(row)));
      const before = row.revision;
      Object.assign(row, { revision: before + 1, deleted: true, updatedAt: now() });
      appendHistory(row, 'deleted', before, mutationId, ctx.sub);
      return record(ctx, id, mutationId, { op: 'delete', scope, request }, res(200, view(row)));
    },
  };
  return api;
}
