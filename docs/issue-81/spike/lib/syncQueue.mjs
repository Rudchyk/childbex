// Issue #81 spike: the client's per-annotation save queue (prototype of
// DESIGN-81.md §7–§8). Pure ES module, no DWV, no DOM.
//
// - State-based: each annotation has a DESIRED state (frozen snapshot of a
//   completed dwv command) and the last state the server ACKNOWLEDGED.
// - Serialized per annotation: at most one request in flight per id; later
//   commands only replace the desired state (no lost or reordered writes).
// - An attempt is immutable: { mutationId, op, expectedRevision, payload,
//   scope }. Its scope (project, patient, Series) is fixed when it is built,
//   so a retry or a late response can never apply to another project or load.
//
// Phase 81.1.1 (architecture hardening):
// - F3 outcome classes. COMMITTED: a 2xx with an applied revision.
//   NOT COMMITTED: a refusal whose code the API produces only after its
//   idempotency lookup (NOT_COMMITTED_CODES). Everything else — a network
//   error, a timeout, 5xx, 401/403/404, an unparseable body — leaves the
//   attempt's outcome UNKNOWN: the attempt is kept as `unknown` and is the
//   only thing ever re-sent for that id (same mutationId) until a definite
//   answer to it arrives. A session change, a later local change (even a
//   delete) or a new load never drops it, and the id is never "saved" while
//   it exists (the false "saved" ghost of Phase 81.1).
// - F2 reconciliation. The ack is the revision THIS request applied
//   (`body.revision`), never `current.revision`. If the server has moved on
//   since (current.revision ≠ applied), the id goes to 'conflict'
//   (CHANGED_SINCE) unless the current server state is exactly the desired
//   state.
// - OD-14 temporary unsaved mode: markUnpersistable(id, code) when the latest
//   local state cannot be stored (e.g. outside the image): 'notSaved', nothing
//   older is sent in its place, guards count it as unsaved.
// - Hydration never overwrites a local draft: adopt() refuses any id that is
//   not cleanly saved; drafts() lists them for the hydration merge.
//
// Per-annotation status: 'saved' | 'pending' | 'saving' | 'error' |
// 'conflict' | 'blocked' | 'notSaved'.
import { NOT_COMMITTED_CODES } from './apiContract.mjs';

const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};
const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const same = (a, b) => canonical(a) === canonical(b);
const RETRYABLE = new Set(['MAINTENANCE_FROZEN', 'REVIEW_LOCKED']);
// 400 INVALID_REQUEST is answered before anything is read or written.
const DEFINITE = new Set([...NOT_COMMITTED_CODES, 'INVALID_REQUEST']);

/** committed | notCommitted | unknown, from a transport result (or a thrown error: unknown). */
export function classifyOutcome(result) {
  const { status, body } = result ?? {};
  if ((status === 200 || status === 201) && Number.isInteger(body?.revision) && typeof body?.deleted === 'boolean' && body?.current) {
    return 'committed';
  }
  const code = typeof body?.code === 'string' ? body.code.split(':')[0] : null;
  if (status >= 400 && status < 500 && code && DEFINITE.has(code)) return 'notCommitted';
  return 'unknown';
}

export function createSyncQueue({ transport, subject, currentSubject, scope = null, newId = () => globalThis.crypto.randomUUID(), onChange = () => {} }) {
  /** id -> entry */
  const entries = new Map();
  const emit = (e) => onChange({ id: e.id, status: e.status, code: e.code ?? null });

  const entry = (id) => {
    let e = entries.get(id);
    if (!e) {
      // Unknown to the server until a create is acknowledged.
      e = { id, acked: { revision: 0, deleted: true, payload: null }, desired: null, inflight: null, unknown: null,
        status: 'saved', code: null, conflict: null, retryable: false, unpersistable: null };
      entries.set(id, e);
    }
    return e;
  };
  const stateEquals = (desired, view) => (desired.deleted ? view.deleted
    : !view.deleted && same(view.representation, desired.payload.representation) && view.patientImageId === desired.payload.patientImageId);
  const isSynced = (e) => !e.unknown && !e.unpersistable && (e.desired === null ||
    (e.desired.deleted ? e.acked.deleted : !e.acked.deleted && same(e.acked.payload, e.desired.payload)));

  const settle = (e, status, code = null) => {
    e.status = status;
    e.code = code;
    emit(e);
  };

  const pump = async (e) => {
    if (e.inflight || ['error', 'conflict', 'blocked'].includes(e.status)) return;
    // An attempt whose outcome is unknown is resolved first, as itself.
    if (e.unknown) return send(e, e.unknown);
    if (e.unpersistable) return settle(e, 'notSaved', e.unpersistable);
    if (isSynced(e)) return settle(e, 'saved');
    // Never on the server (no acknowledged create, nothing possibly committed): nothing to send.
    if (e.desired.deleted && e.acked.revision === 0) return settle(e, 'saved');
    const attempt = deepFreeze({
      mutationId: newId(),
      op: e.desired.deleted ? 'delete' : 'put',
      expectedRevision: e.acked.revision,
      payload: e.desired.deleted ? null : e.desired.payload,
      scope,
    });
    return send(e, attempt);
  };

  const send = async (e, attempt) => {
    if (currentSubject() !== subject) {
      // Never sent with another user's session. An unknown attempt stays
      // exactly as it is: only its own subject can reconcile it.
      return settle(e, 'blocked', 'SESSION_CHANGED');
    }
    e.inflight = attempt;
    settle(e, 'saving');
    let result;
    try {
      result = await transport(e.id, attempt);
    } catch {
      result = { status: 0, body: { code: 'NETWORK' } };
    }
    e.inflight = null;
    const kind = classifyOutcome(result);
    if (kind === 'unknown') {
      // It may have been committed: keep THIS attempt, nothing else is sent for this id.
      e.unknown = attempt;
      e.retryable = true;
      return settle(e, 'error', result.status === 0 ? 'NETWORK' : `UNKNOWN_${result.status}${result.body?.code ? `:${result.body.code}` : ''}`);
    }
    // A definite answer to this attempt (and so to the unknown one, if it was).
    if (e.unknown?.mutationId === attempt.mutationId) e.unknown = null;
    if (kind === 'committed') {
      const { body } = result;
      e.acked = { revision: body.revision, deleted: body.deleted, payload: attempt.op === 'put' ? attempt.payload : null };
      if (body.current.revision !== body.revision) {
        // The server moved on after this request (another tab or session).
        if (e.desired && !e.unpersistable && stateEquals(e.desired, body.current)) {
          e.acked = { revision: body.current.revision, deleted: body.current.deleted, payload: e.desired.deleted ? null : e.desired.payload };
        } else {
          e.conflict = body.current;
          return settle(e, 'conflict', 'CHANGED_SINCE');
        }
      }
      settle(e, 'pending');
      return pump(e);
    }
    if (result.body.code === 'REVISION_CONFLICT') {
      e.conflict = result.body.current ?? null;
      return settle(e, 'conflict', 'REVISION_CONFLICT');
    }
    // Refused, not committed: nothing to reconcile; a retry is rebuilt from the desired state.
    e.retryable = RETRYABLE.has(result.body.code);
    return settle(e, 'error', result.body.code);
  };

  const api = {
    scope,
    subject,
    /** A completed dwv command's resulting state of annotation `id`. */
    submit(id, desired) {
      const e = entry(id);
      e.desired = deepFreeze(structuredClone(desired));
      e.unpersistable = null;
      if (['saved', 'notSaved'].includes(e.status)) settle(e, 'pending');
      return pump(e);
    },
    /** OD-14: the latest local state of `id` cannot be stored (code says why). */
    markUnpersistable(id, code) {
      const e = entry(id);
      e.unpersistable = code;
      if (['saved', 'pending', 'notSaved'].includes(e.status) && !e.inflight) settle(e, 'notSaved', code);
    },
    /** Explicit retry: the unknown attempt itself if there is one, else a fresh attempt. */
    retry(id) {
      const e = entries.get(id);
      if (!e || !['error', 'blocked'].includes(e.status)) return Promise.resolve();
      settle(e, 'pending');
      return pump(e);
    },
    /** Conflict: keep the local draft, based on the server's current revision. */
    keepMine(id) {
      const e = entries.get(id);
      if (!e || e.status !== 'conflict' || !e.conflict) return Promise.resolve();
      e.acked = { revision: e.conflict.revision, deleted: e.conflict.deleted, payload: e.conflict.representation
        ? { patientImageId: e.conflict.patientImageId, representation: e.conflict.representation, imageFingerprint: e.conflict.imageFingerprint, imageSha256: e.conflict.imageSha256 } : null };
      e.conflict = null;
      settle(e, 'pending');
      return pump(e);
    },
    /** Conflict: accept the server's state (the caller re-applies it to dwv without undo history). */
    takeServer(id) {
      const e = entries.get(id);
      if (!e || e.status !== 'conflict' || !e.conflict) return null;
      const server = e.conflict;
      e.acked = { revision: server.revision, deleted: server.deleted, payload: server.representation
        ? { patientImageId: server.patientImageId, representation: server.representation, imageFingerprint: server.imageFingerprint, imageSha256: server.imageSha256 } : null };
      e.desired = null;
      e.conflict = null;
      e.unpersistable = null;
      settle(e, 'saved');
      return server;
    },
    /**
     * Marks an annotation restored from the server as saved at its revision.
     * Refused (false) when this id has any local state that is not cleanly
     * saved: hydration never overwrites a draft or an unknown attempt.
     */
    adopt(id, revision, payload) {
      const existing = entries.get(id);
      if (existing && (existing.status !== 'saved' || existing.unknown || existing.inflight || (existing.desired !== null && !isSynced(existing)))) return false;
      const e = entry(id);
      e.acked = { revision, deleted: false, payload: deepFreeze(structuredClone(payload)) };
      e.desired = null;
      settle(e, 'saved');
      return true;
    },
    /** Local states the server does not (or may not) have: drawn instead of the server's at hydration. */
    drafts: () => [...entries.values()].filter((e) => e.status !== 'saved' || e.unknown)
      .map((e) => ({ id: e.id, status: e.status, unknown: !!e.unknown, desired: e.desired })),
    status: (id) => entries.get(id)?.status,
    /** Anything not durably saved (navigation / logout guard). */
    hasUnsaved: () => [...entries.values()].some((e) => e.status !== 'saved' || !!e.unknown),
    /** Attempts whose outcome is unknown (the strongest guard warning). */
    unknownIds: () => [...entries.values()].filter((e) => e.unknown).map((e) => e.id),
    summary: () => Object.fromEntries([...entries.values()].map((e) => [e.id, {
      status: e.status, code: e.code, revision: e.acked.revision, unknown: !!e.unknown,
      retryable: e.status === 'error' && (!!e.unknown || !!e.retryable),
    }])),
    idle: async () => {
      for (let i = 0; i < 1000 && [...entries.values()].some((e) => e.inflight); i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
  return api;
}

/**
 * One queue per (subject, project, patient, Series) for the page's lifetime:
 * a new load of the same Series, a project switch or a user switch never
 * discards another queue's unknown attempts or drafts. Guards ask the registry.
 */
export function createQueueRegistry({ transport, currentSubject, newId, onChange = () => {} }) {
  const queues = new Map();
  const keyOf = (subject, scope) => `${subject}|${scope.projectId}|${scope.patientId}|${scope.seriesId}`;
  return {
    queueFor(subject, scope) {
      const key = keyOf(subject, scope);
      if (!queues.has(key)) {
        const frozen = Object.freeze({ ...scope });
        queues.set(key, createSyncQueue({ transport, subject, currentSubject, scope: frozen, newId, onChange: (e) => onChange({ ...e, key }) }));
      }
      return queues.get(key);
    },
    /** Navigation / logout guard: every queue with unsaved or unknown state. */
    unsaved: () => [...queues.entries()].filter(([, q]) => q.hasUnsaved()).map(([key, q]) => ({ key, unknown: q.unknownIds(), summary: q.summary() })),
    /** Explicit, user-confirmed discard (e.g. logout anyway): reports what was given up. */
    discard(subject) {
      const dropped = [];
      for (const [key, q] of queues) if (key.startsWith(`${subject}|`)) { dropped.push({ key, unknown: q.unknownIds() }); queues.delete(key); }
      return dropped;
    },
  };
}
