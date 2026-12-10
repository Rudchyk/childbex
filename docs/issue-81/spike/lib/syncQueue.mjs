// Issue #81 Phase 81.1 spike: the client's per-annotation save queue
// (prototype of DESIGN-81.md §7). Pure ES module, no DWV, no DOM.
//
// - State-based: each annotation has a DESIRED state (frozen snapshot of a
//   completed dwv command) and the last state the server ACKNOWLEDGED.
// - Serialized per annotation: at most one request in flight per id; later
//   commands only replace the desired state (no lost or reordered writes).
// - An attempt is immutable: { mutationId, op, expectedRevision, payload }.
//   An attempt whose outcome is UNKNOWN (network) is retried only as the
//   SAME attempt (same mutationId): the server replays a committed one.
//   Never a blind replay with a new id. An attempt that was refused (not
//   committed) or never sent is dropped: a retry is built from the CURRENT
//   desired state (a stale attempt would resend a superseded state).
// - 409 REVISION_CONFLICT stops that id: 'conflict', the local desired state
//   is kept as a draft until the user chooses (keep mine / take server).
// - Bound to one authenticated subject and one load: a send for another
//   subject (user switch) is refused locally ('blocked').
//
// Per-annotation status: 'saved' | 'pending' | 'saving' | 'error' | 'conflict' | 'blocked'.

const deepFreeze = (o) => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const RETRYABLE = new Set(['MAINTENANCE_FROZEN', 'REVIEW_LOCKED']);

export function createSyncQueue({ transport, subject, currentSubject, newId = () => globalThis.crypto.randomUUID(), onChange = () => {} }) {
  /** id -> entry */
  const entries = new Map();
  const statusOf = (e) => e.status;
  const emit = (e) => onChange({ id: e.id, status: e.status, code: e.code ?? null });

  const entry = (id) => {
    let e = entries.get(id);
    if (!e) {
      // Unknown to the server until a create is acknowledged.
      e = { id, acked: { revision: 0, deleted: true, payload: null }, desired: null, inflight: null, failed: null, status: 'saved', code: null, conflict: null };
      entries.set(id, e);
    }
    return e;
  };
  const isSynced = (e) => e.desired === null ||
    (e.desired.deleted ? e.acked.deleted : !e.acked.deleted && same(e.acked.payload, e.desired.payload));

  const settle = (e, status, code = null) => {
    e.status = status;
    e.code = code;
    emit(e);
  };

  const pump = async (e) => {
    if (e.inflight || ['error', 'conflict', 'blocked'].includes(e.status)) return;
    if (isSynced(e)) return settle(e, 'saved');
    // Created and deleted before the server ever saw it: nothing to send.
    if (e.desired.deleted && e.acked.revision === 0) return settle(e, 'saved');
    const attempt = deepFreeze({
      mutationId: newId(),
      op: e.desired.deleted ? 'delete' : 'put',
      expectedRevision: e.acked.revision,
      payload: e.desired.deleted ? null : e.desired.payload,
    });
    return send(e, attempt);
  };

  const send = async (e, attempt) => {
    if (currentSubject() !== subject) {
      // Never send one user's change with another user's session. Not sent:
      // nothing to reconcile, the retry is rebuilt from the desired state.
      e.failed = null;
      return settle(e, 'blocked', 'SESSION_CHANGED');
    }
    e.inflight = attempt;
    e.failed = null;
    settle(e, 'saving');
    let result;
    try {
      result = await transport(e.id, attempt);
    } catch {
      // Outcome unknown (it may have been committed): keep THIS attempt.
      e.inflight = null;
      e.failed = attempt;
      return settle(e, 'error', 'NETWORK');
    }
    e.inflight = null;
    if (result.status === 200 || result.status === 201) {
      e.acked = { revision: result.body.revision, deleted: result.body.deleted, payload: attempt.payload ?? e.acked.payload };
      settle(e, 'pending');
      return pump(e);
    }
    if (result.status === 409 && result.body?.code === 'REVISION_CONFLICT') {
      e.conflict = result.body.current ?? null;
      return settle(e, 'conflict', 'REVISION_CONFLICT');
    }
    // Refused, so not committed: nothing to reconcile. A retryable refusal
    // (freeze, snapshot lock) only marks the error as worth retrying.
    e.failed = null;
    e.retryable = RETRYABLE.has(result.body?.code);
    return settle(e, 'error', result.body?.code ?? `HTTP_${result.status}`);
  };

  return {
    /** A completed dwv command's resulting state of annotation `id`. */
    submit(id, desired) {
      const e = entry(id);
      e.desired = deepFreeze(structuredClone(desired));
      if (e.status === 'saved') settle(e, 'pending');
      return pump(e);
    },
    /** Explicit retry of a failed attempt (same mutationId), or a fresh one. */
    retry(id) {
      const e = entries.get(id);
      if (!e || !['error', 'blocked'].includes(e.status)) return Promise.resolve();
      const attempt = e.failed;
      settle(e, 'pending');
      return attempt ? send(e, attempt) : pump(e);
    },
    /** Conflict: keep the local draft, based on the server's current revision. */
    keepMine(id) {
      const e = entries.get(id);
      if (!e || e.status !== 'conflict' || !e.conflict) return Promise.resolve();
      e.acked = { revision: e.conflict.revision, deleted: e.conflict.deleted, payload: e.conflict.representation ? { representation: e.conflict.representation } : null };
      e.conflict = null;
      settle(e, 'pending');
      return pump(e);
    },
    /** Conflict: accept the server's state (the caller re-applies it to dwv without undo history). */
    takeServer(id) {
      const e = entries.get(id);
      if (!e || e.status !== 'conflict' || !e.conflict) return null;
      const server = e.conflict;
      e.acked = { revision: server.revision, deleted: server.deleted, payload: null };
      e.desired = null;
      e.conflict = null;
      settle(e, 'saved');
      return server;
    },
    /** Marks an annotation restored from the server as saved at its revision. */
    adopt(id, revision, payload) {
      const e = entry(id);
      e.acked = { revision, deleted: false, payload: deepFreeze(structuredClone(payload)) };
      e.desired = null;
      settle(e, 'saved');
    },
    status: (id) => (entries.has(id) ? statusOf(entries.get(id)) : undefined),
    /** Anything not durably saved (navigation / logout guard). */
    hasUnsaved: () => [...entries.values()].some((e) => e.status !== 'saved'),
    summary: () => Object.fromEntries([...entries.values()].map((e) => [e.id, { status: e.status, code: e.code, revision: e.acked.revision, retryable: e.status === 'error' && (e.code === 'NETWORK' || !!e.retryable) }])),
    idle: async () => {
      for (let i = 0; i < 1000 && [...entries.values()].some((e) => e.inflight); i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
}
