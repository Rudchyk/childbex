/**
 * Issue #81: the per-Series save queue (DESIGN-81.md §7–§8.3). The
 * production port of the approved spike queue (`spike/lib/syncQueue.mjs`)
 * with the 81.2d contract. No DWV, no DOM, no browser storage: drafts live
 * in memory only.
 *
 * - State-based: per annotation a DESIRED state (a deep-frozen copy of a
 *   completed dwv command's result) and the last state the server
 *   ACKNOWLEDGED (the revision a request applied, never `current`'s).
 * - At most one request in flight per annotation; later states only replace
 *   the desired state (coalescing). Different annotations are independent.
 * - An attempt is immutable (key, expected revision, payload, exact body,
 *   scope, subject). An attempt whose outcome is UNKNOWN is kept and is the
 *   only request ever sent for that id until a definite answer to that same
 *   key arrives (F3, 81.2d).
 * - Never sent while the signed-in user is not the queue's subject.
 * - F20: a state is sent automatically only in the authorization generation
 *   it was completed in. After a new login, also of the same user, only an
 *   explicit retry (or "Keep mine") continues, in the generation of then.
 * - A disposed (discarded) queue sends nothing and ignores late responses (F9);
 *   the transport checks its liveness before every actual fetch (F16). A
 *   request already dispatched is not recalled and may still commit.
 *
 * Status per annotation: saved | pending | saving | error | conflict |
 * blocked | notSaved.
 */
import {
  parseAnnotationView,
  payloadOfView,
  samePayload,
  viewMatchesPayload,
  type AnnotationPayload,
  type AnnotationScope,
  type AnnotationView,
  type Attempt,
  type SendResult,
} from './apiContract';
import type { UnpersistableBinding } from './imageIdentity';
import { validateRepresentation, type AnnotationRepresentation } from './representation';
import {
  CALIBRATION_BASIS,
  deepFreeze,
  frozenCopy,
  isFingerprint,
  isObject,
  isSha256,
  isUuid,
  newUuid,
} from './util';

export type AnnotationStatus =
  | 'saved'
  | 'pending'
  | 'saving'
  | 'error'
  | 'conflict'
  | 'blocked'
  | 'notSaved';

/** The resulting state of one completed dwv command. */
export type DesiredState =
  | { readonly deleted: true }
  | { readonly deleted: false; readonly payload: AnnotationPayload };

/** OD-14: why the latest local state cannot be stored, and (F8) what it was. */
export interface Unpersistable {
  readonly code: string;
  /** The local representation, kept in memory only to show it as "not saved". */
  readonly local: AnnotationRepresentation | null;
  /**
   * F17: the image `local` was drawn on (id, SOP identity, fingerprint,
   * SHA-256). Without it, `local` is never shown on another load.
   */
  readonly binding: UnpersistableBinding | null;
  /** F22: the local state is a deletion that was never sent (`local` is null). */
  readonly deleted?: true;
}

export interface SaveTransport {
  /**
   * `isLive` (F16): false once the queue is discarded; checked before every
   * fetch. `generation` (F20): the only one it may be sent in.
   */
  send(attempt: Attempt, isLive?: () => boolean, generation?: string): Promise<SendResult>;
}

export interface QueueEvent {
  readonly id: string;
  readonly status: AnnotationStatus;
  readonly code: string | null;
}

/** One annotation's state, for selectors and guards. */
export interface QueueEntrySnapshot {
  readonly id: string;
  readonly status: AnnotationStatus;
  readonly code: string | null;
  /** The acknowledged revision (0: unknown to the server). */
  readonly revision: number;
  /** An attempt whose outcome is unknown exists (never "saved" while it does). */
  readonly unknown: boolean;
  /** An explicit retry may help (the unknown attempt itself, or a fresh attempt). */
  readonly retryable: boolean;
  /** The server state in a conflict. */
  readonly conflict: AnnotationView | null;
  /** Why "Use saved version" was refused (F7), while the conflict stays. */
  readonly resolutionRefused: string | null;
  readonly unpersistable: Unpersistable | null;
}

/** A local state the server does not (or may not) have: drawn instead of the server's copy. */
export interface Draft {
  readonly id: string;
  readonly status: AnnotationStatus;
  readonly unknown: boolean;
  readonly desired: DesiredState | null;
  readonly unpersistable: Unpersistable | null;
}

export type TakeServerResult =
  | { ok: true; server: AnnotationView }
  | { ok: false; code: string };

export interface SaveQueue {
  readonly subject: string;
  readonly scope: AnnotationScope;
  /** A completed dwv command's resulting state of annotation `id`. */
  submit(id: string, desired: DesiredState): Promise<void>;
  /**
   * OD-14: the latest local state of `id` cannot be stored (`local`: what it
   * was, F8; `binding`: the image it was drawn on, F17).
   */
  markUnpersistable(
    id: string,
    code: string,
    local?: AnnotationRepresentation | null,
    binding?: UnpersistableBinding | null
  ): void;
  /**
   * F22 (OD-14): `id` was deleted on a load that cannot be persisted. Nothing
   * is sent; what the server has (or may get from a request already on its
   * way) stays. Without any stored state there is nothing left to save.
   */
  markDeletedUnsaved(id: string, code: string): void;
  /** Explicit retry: the unknown attempt itself if there is one, else a fresh attempt. */
  retry(id: string): Promise<void>;
  /** The same without the user (logout): only in the generation the state belongs to (F20). */
  resume(id: string): Promise<void>;
  /** Conflict: keep the local draft, written over the server's current revision. */
  keepMine(id: string): Promise<void>;
  /**
   * Conflict: accept the server's state, only if `verify` (F7: image
   * SHA-256, identity, geometry, exact rebuild) finds nothing wrong with it.
   * Otherwise the conflict stays, with the reason.
   *
   * F21: `apply` then shows it. Only when it succeeded (null) is the local
   * draft given up; a code, or an exception, leaves draft and conflict.
   */
  takeServer(
    id: string,
    verify: (server: AnnotationView) => string | null,
    apply?: (server: AnnotationView) => string | null
  ): TakeServerResult;
  /** A restored server record is "saved" at its revision; false if it would replace local state. */
  adopt(record: AnnotationView): boolean;
  /** Whether `adopt` would accept the record now (nothing changes). */
  canAdopt(record: AnnotationView): boolean;
  /** F18: the state the server last acknowledged for `id` (revision 0: never on the server). */
  acknowledged(id: string): AcknowledgedState | undefined;
  /**
   * 81.3b: a point in this queue's acknowledgements. A list request started
   * at mark `m` was answered from a state that includes every
   * acknowledgement with `at <= m`; a later one may be missing from it.
   */
  ackMark(): number;
  /** 81.3b: the cleanly saved, live annotations, with the mark of their last acknowledgement. */
  liveAcknowledged(): LiveAcknowledged[];
  /**
   * 81.3b: explicitly gives up a local state that is not saved ("not saved",
   * or refused by the server): the acknowledged state stands again. Sends
   * nothing. Refused (false) while a request is in flight or its outcome is
   * unknown, and in a conflict (which has its own two answers).
   *
   * F21: `apply` shows the acknowledged state (the queue already reads as
   * discarded); a code, or an exception, restores the local state.
   */
  discardLocal(id: string, apply?: () => string | null): boolean;
  /**
   * Ids with a request started and not answered. Such a request may already
   * have reached the server: discarding the queue does not cancel it (F16).
   */
  inFlightIds(): string[];
  drafts(): Draft[];
  status(id: string): AnnotationStatus | undefined;
  snapshot(): QueueEntrySnapshot[];
  hasUnsaved(): boolean;
  unknownIds(): string[];
  /** Resolves when no request of this queue is in flight. */
  idle(): Promise<void>;
  /** F9: sends nothing more and ignores late responses. Irreversible. */
  dispose(): void;
  isDisposed(): boolean;
}

/** The last state the server acknowledged for one annotation. */
export interface AcknowledgedState {
  readonly revision: number;
  readonly deleted: boolean;
  readonly payload: AnnotationPayload | null;
}

/** 81.3b: a live annotation the server acknowledged, for the list reconciliation. */
export interface LiveAcknowledged {
  readonly id: string;
  /** `ackMark()` right after this acknowledgement. */
  readonly at: number;
}

interface Acked {
  revision: number;
  deleted: boolean;
  payload: AnnotationPayload | null;
}

interface Entry {
  readonly id: string;
  acked: Acked;
  /** `ackMark()` of the last acknowledgement. */
  ackedAt: number;
  desired: DesiredState | null;
  inflight: Attempt | null;
  unknown: Attempt | null;
  /** F20: the authorization generation the user last acted in on this annotation. */
  generation: string | undefined;
  status: AnnotationStatus;
  code: string | null;
  conflict: AnnotationView | null;
  resolutionRefused: string | null;
  retryable: boolean;
  unpersistable: Unpersistable | null;
}

/** A payload the server could accept (syntax and representation shape). */
export const isValidPayload = (value: unknown): value is AnnotationPayload =>
  isObject(value) &&
  isUuid(value.patientImageId) &&
  isSha256(value.imageSha256) &&
  isFingerprint(value.imageFingerprint) &&
  (value.calibrationBasis === undefined ||
    value.calibrationBasis === null ||
    (typeof value.calibrationBasis === 'string' && CALIBRATION_BASIS.test(value.calibrationBasis))) &&
  Object.keys(value).every((key) =>
    ['patientImageId', 'imageSha256', 'imageFingerprint', 'representation', 'calibrationBasis'].includes(key)
  ) &&
  validateRepresentation(value.representation).ok;

const isValidScope = (scope: AnnotationScope) =>
  isUuid(scope.projectId) && isUuid(scope.patientId) && isUuid(scope.studyId) && isUuid(scope.seriesId);

/** The PUT body (the server hashes exactly these fields). */
const putBody = (payload: AnnotationPayload) =>
  JSON.stringify({
    patientImageId: payload.patientImageId,
    imageSha256: payload.imageSha256,
    imageFingerprint: payload.imageFingerprint,
    ...(payload.calibrationBasis !== undefined ? { calibrationBasis: payload.calibrationBasis } : {}),
    representation: payload.representation,
  });

/** F17: a binding is kept only when every part of it is well formed. */
const validBinding = (value: unknown): UnpersistableBinding | null =>
  isObject(value) &&
  isUuid(value.patientImageId) &&
  isSha256(value.imageSha256) &&
  isFingerprint(value.imageFingerprint) &&
  typeof value.sopInstanceUid === 'string' &&
  value.sopInstanceUid !== '' &&
  typeof value.sopClassUid === 'string' &&
  value.sopClassUid !== ''
    ? deepFreeze({
        patientImageId: value.patientImageId,
        imageSha256: value.imageSha256,
        imageFingerprint: value.imageFingerprint,
        sopInstanceUid: value.sopInstanceUid,
        sopClassUid: value.sopClassUid,
      })
    : null;

const HELD: readonly AnnotationStatus[] = ['error', 'conflict', 'blocked'];

export const createSaveQueue = ({
  transport,
  subject,
  scope,
  currentSubject,
  currentGeneration = () => '',
  newId = newUuid,
  onChange = () => undefined,
}: {
  transport: SaveTransport;
  /** The user (token `sub`) this queue belongs to. */
  subject: string;
  scope: AnnotationScope;
  /** The signed-in user now (undefined: nobody). */
  currentSubject: () => string | undefined;
  /**
   * F20: the authorization generation the queue's subject validly owns now
   * (undefined: none). Default: one for the page's lifetime.
   */
  currentGeneration?: () => string | undefined;
  newId?: () => string;
  onChange?: (event: QueueEvent) => void;
}): SaveQueue => {
  if (typeof subject !== 'string' || !subject) throw new Error('A save queue needs a subject');
  if (!isValidScope(scope)) throw new Error('A save queue needs a complete project scope');
  const frozenScope: AnnotationScope = Object.freeze({
    projectId: scope.projectId,
    patientId: scope.patientId,
    studyId: scope.studyId,
    seriesId: scope.seriesId,
  });
  const entries = new Map<string, Entry>();
  const running = new Set<Promise<void>>();
  let disposed = false;
  let marks = 0;
  const acknowledge = (e: Entry, acked: Acked) => {
    e.acked = acked;
    marks += 1;
    e.ackedAt = marks;
  };

  const generationNow = () => (currentSubject() === subject ? currentGeneration() : undefined);
  const isOwn = (generation: string | undefined) =>
    generation !== undefined && generationNow() === generation;

  const emit = (e: Entry) => {
    if (disposed) return;
    try {
      onChange({ id: e.id, status: e.status, code: e.code });
    } catch {
      // A listener never breaks the queue.
    }
  };
  const settle = (e: Entry, status: AnnotationStatus, code: string | null = null) => {
    e.status = status;
    e.code = code;
    emit(e);
  };
  const entry = (id: string) => {
    let e = entries.get(id);
    if (!e) {
      // Unknown to the server until a create is acknowledged.
      e = {
        id,
        acked: { revision: 0, deleted: true, payload: null },
        ackedAt: 0,
        desired: null,
        inflight: null,
        unknown: null,
        generation: undefined,
        status: 'saved',
        code: null,
        conflict: null,
        resolutionRefused: null,
        retryable: false,
        unpersistable: null,
      };
      entries.set(id, e);
    }
    return e;
  };
  const isSynced = (e: Entry) =>
    !e.unknown &&
    !e.unpersistable &&
    (e.desired === null ||
      (e.desired.deleted
        ? e.acked.deleted
        : !e.acked.deleted && samePayload(e.acked.payload, e.desired.payload)));
  /** F19: the same equality as the response validation (`viewMatchesPayload`). */
  const desiredEquals = (desired: DesiredState, view: AnnotationView) =>
    desired.deleted ? view.deleted : viewMatchesPayload(view, desired.payload);

  const buildAttempt = (e: Entry, desired: DesiredState): Attempt => {
    const mutationId = newId();
    if (!isUuid(mutationId)) throw new Error('Idempotency keys must be lowercase UUIDv4');
    return deepFreeze({
      annotationId: e.id,
      mutationId,
      op: desired.deleted ? 'delete' : 'put',
      expectedRevision: e.acked.revision,
      payload: desired.deleted ? null : desired.payload,
      body: desired.deleted ? null : putBody(desired.payload),
      scope: frozenScope,
      subject,
    });
  };

  const track = (work: Promise<void>) => {
    running.add(work);
    void work.finally(() => running.delete(work));
    return work;
  };

  const pump = (e: Entry): Promise<void> => {
    if (disposed || e.inflight || HELD.includes(e.status)) return Promise.resolve();
    // An attempt whose outcome is unknown is resolved first, as itself.
    if (e.unknown) return track(send(e, e.unknown));
    if (e.unpersistable) {
      settle(e, 'notSaved', e.unpersistable.code);
      return Promise.resolve();
    }
    if (isSynced(e) || !e.desired) {
      settle(e, 'saved');
      return Promise.resolve();
    }
    // Never on the server (no acknowledged create, nothing possibly committed): nothing to send.
    if (e.desired.deleted && e.acked.revision === 0) {
      settle(e, 'saved');
      return Promise.resolve();
    }
    return track(send(e, buildAttempt(e, e.desired)));
  };

  const send = async (e: Entry, attempt: Attempt): Promise<void> => {
    if (disposed) return;
    const { generation } = e;
    if (!isOwn(generation)) {
      // Never sent with another session, whoever's. An unknown attempt stays as it is.
      settle(e, 'blocked', 'SESSION_CHANGED');
      return;
    }
    e.inflight = attempt;
    settle(e, 'saving');
    let result: SendResult;
    try {
      result = await transport.send(attempt, () => !disposed, generation);
    } catch {
      result = { kind: 'unknown', status: null, code: 'NETWORK' };
    }
    // F9: a discarded queue never changes again, whatever arrives late.
    if (disposed) return;
    e.inflight = null;
    if (result.kind === 'notSent') {
      // It never left the client; a fresh attempt is rebuilt later (an unknown one is kept).
      settle(e, 'blocked', 'SESSION_CHANGED');
      return;
    }
    if (result.kind === 'unknown') {
      // It may have been committed: keep THIS attempt; nothing else is sent for this id.
      e.unknown = attempt;
      e.retryable = true;
      if (!isOwn(generation)) settle(e, 'blocked', 'SESSION_CHANGED');
      else settle(e, 'error', result.code);
      return;
    }
    if (result.kind === 'committed' && !isOwn(generation)) {
      // 81.4b: confirmed to a session that has ended. Nothing becomes "saved"
      // and nothing follows by itself: the owner's explicit retry repeats
      // exactly this attempt, and the server recognises it.
      e.unknown = attempt;
      e.retryable = true;
      settle(e, 'blocked', 'SESSION_CHANGED');
      return;
    }
    // A definite answer to this attempt (and so to the unknown one, if it was).
    if (e.unknown?.mutationId === attempt.mutationId) e.unknown = null;
    if (result.kind === 'committed') {
      const r = result.response;
      acknowledge(e, { revision: r.revision, deleted: r.deleted, payload: attempt.payload });
      e.retryable = false;
      if (r.current.revision !== r.revision) {
        // The server moved on after this request (another tab, session or device).
        if (e.desired && !e.unpersistable && desiredEquals(e.desired, r.current)) {
          acknowledge(e, {
            revision: r.current.revision,
            deleted: r.current.deleted,
            payload: e.desired.deleted ? null : e.desired.payload,
          });
        } else {
          e.conflict = r.current;
          settle(e, 'conflict', 'CHANGED_SINCE');
          return;
        }
      }
      settle(e, 'pending');
      await pump(e);
      return;
    }
    // Not committed: nothing to reconcile; a retry is rebuilt from the desired state.
    if (result.code === 'REVISION_CONFLICT') {
      if (result.current) {
        e.conflict = result.current;
        e.retryable = false;
        settle(e, 'conflict', 'REVISION_CONFLICT');
      } else {
        // The conflict's server state was unreadable: a fresh attempt asks again.
        e.retryable = true;
        settle(e, 'error', 'REVISION_CONFLICT');
      }
      return;
    }
    e.retryable = false;
    settle(e, 'error', result.code);
  };

  /**
   * The validated view if adopting it replaces no local state: no draft,
   * unknown attempt, request in flight or "not saved" state, never an older
   * revision, and (F18) never different content at the same revision.
   */
  const adoptable = (record: AnnotationView): AnnotationView | null => {
    const view = parseAnnotationView(record);
    if (disposed || !view || view.deleted) return null;
    const existing = entries.get(view.id);
    if (!existing) return view;
    if (
      existing.status !== 'saved' ||
      existing.unknown ||
      existing.inflight ||
      existing.unpersistable ||
      (existing.desired !== null && !isSynced(existing)) ||
      existing.acked.revision > view.revision
    )
      return null;
    if (
      existing.acked.revision === view.revision &&
      (existing.acked.deleted || !samePayload(existing.acked.payload, payloadOfView(view)))
    )
      return null;
    return view;
  };

  const api: SaveQueue = {
    subject,
    scope: frozenScope,
    submit(id, desired) {
      if (disposed || !isUuid(id)) return Promise.resolve();
      const e = entry(id);
      if (!desired || (desired.deleted !== true && !isValidPayload((desired as { payload?: unknown }).payload))) {
        // Fail closed: a state the server could never accept is not sent, and not "saved".
        api.markUnpersistable(id, 'invalidState');
        return Promise.resolve();
      }
      e.desired = desired.deleted ? deepFreeze({ deleted: true }) : frozenCopy(desired);
      e.unpersistable = null;
      e.generation = generationNow();
      if (e.status !== 'conflict') e.resolutionRefused = null;
      if (e.status === 'saved' || e.status === 'notSaved') settle(e, 'pending');
      return pump(e);
    },
    markUnpersistable(id, code, local = null, binding = null) {
      if (disposed || !isUuid(id)) return;
      const e = entry(id);
      e.unpersistable = deepFreeze({
        code,
        local: local ? structuredClone(local) : null,
        binding: local ? validBinding(binding) : null,
      });
      if (e.status !== 'conflict') e.resolutionRefused = null;
      if (['saved', 'pending', 'notSaved'].includes(e.status) && !e.inflight) settle(e, 'notSaved', code);
    },
    markDeletedUnsaved(id, code) {
      if (disposed || !isUuid(id)) return;
      const e = entry(id);
      if (e.acked.deleted && !e.inflight && !e.unknown && e.status !== 'conflict') {
        // Nothing of it is stored, or can still become so.
        e.desired = null;
        e.unpersistable = null;
        e.resolutionRefused = null;
        e.retryable = false;
        settle(e, 'saved');
        return;
      }
      e.unpersistable = deepFreeze({ code, local: null, binding: null, deleted: true as const });
      if (e.status !== 'conflict') e.resolutionRefused = null;
      if (['saved', 'pending', 'notSaved'].includes(e.status) && !e.inflight) settle(e, 'notSaved', code);
      else emit(e);
    },
    retry(id) {
      const e = entries.get(id);
      if (disposed || !e || !(e.status === 'error' || e.status === 'blocked')) return Promise.resolve();
      e.generation = generationNow();
      return api.resume(id);
    },
    resume(id) {
      const e = entries.get(id);
      if (disposed || !e || !(e.status === 'error' || e.status === 'blocked')) return Promise.resolve();
      settle(e, 'pending');
      return pump(e);
    },
    keepMine(id) {
      const e = entries.get(id);
      if (disposed || !e || e.status !== 'conflict' || !e.conflict) return Promise.resolve();
      acknowledge(e, {
        revision: e.conflict.revision,
        deleted: e.conflict.deleted,
        payload: payloadOfView(e.conflict),
      });
      e.conflict = null;
      e.resolutionRefused = null;
      e.generation = generationNow();
      settle(e, 'pending');
      return pump(e);
    },
    takeServer(id, verify, apply = () => null) {
      const e = entries.get(id);
      if (disposed || !e || e.status !== 'conflict' || !e.conflict) return { ok: false, code: 'noConflict' };
      const server = e.conflict;
      let refusal: string | null;
      try {
        refusal = verify(server);
      } catch {
        refusal = 'verifyFailed';
      }
      if (!refusal) {
        try {
          refusal = apply(server);
        } catch {
          refusal = 'applyFailed';
        }
      }
      if (refusal) {
        // F7, F21: the server state is not shown; the draft stays, in conflict.
        e.resolutionRefused = refusal;
        emit(e);
        return { ok: false, code: refusal };
      }
      acknowledge(e, { revision: server.revision, deleted: server.deleted, payload: payloadOfView(server) });
      e.desired = null;
      e.conflict = null;
      e.resolutionRefused = null;
      e.unpersistable = null;
      e.retryable = false;
      settle(e, 'saved');
      return { ok: true, server };
    },
    adopt(record) {
      const view = adoptable(record);
      if (!view) return false;
      const e = entry(view.id);
      acknowledge(e, { revision: view.revision, deleted: false, payload: payloadOfView(view) });
      e.desired = null;
      settle(e, 'saved');
      return true;
    },
    canAdopt: (record) => adoptable(record) !== null,
    acknowledged(id) {
      const e = entries.get(id);
      return e ? deepFreeze({ revision: e.acked.revision, deleted: e.acked.deleted, payload: e.acked.payload }) : undefined;
    },
    ackMark: () => marks,
    liveAcknowledged: () =>
      [...entries.values()]
        .filter((e) => e.status === 'saved' && !e.unknown && e.acked.revision > 0 && !e.acked.deleted && e.acked.payload)
        .map((e) => ({ id: e.id, at: e.ackedAt })),
    discardLocal(id, apply = () => null) {
      const e = entries.get(id);
      if (disposed || !e || e.inflight || e.unknown || !(e.status === 'notSaved' || e.status === 'error')) return false;
      const { desired, unpersistable, retryable, status, code } = e;
      Object.assign(e, { desired: null, unpersistable: null, retryable: false, status: 'saved', code: null });
      let refusal: string | null;
      try {
        refusal = apply();
      } catch {
        refusal = 'applyFailed';
      }
      if (refusal) {
        Object.assign(e, { desired, unpersistable, retryable, status, code, resolutionRefused: refusal });
        emit(e);
        return false;
      }
      e.resolutionRefused = null;
      settle(e, 'saved');
      return true;
    },
    inFlightIds: () => [...entries.values()].filter((e) => e.inflight).map((e) => e.id),
    drafts: () =>
      [...entries.values()]
        .filter((e) => e.status !== 'saved' || e.unknown)
        .map((e) => ({
          id: e.id,
          status: e.status,
          unknown: !!e.unknown,
          desired: e.desired,
          unpersistable: e.unpersistable,
        })),
    status: (id) => entries.get(id)?.status,
    snapshot: () =>
      [...entries.values()].map((e) => ({
        id: e.id,
        status: e.status,
        code: e.code,
        revision: e.acked.revision,
        unknown: !!e.unknown,
        retryable: (e.status === 'error' || e.status === 'blocked') && (!!e.unknown || e.retryable),
        conflict: e.conflict,
        resolutionRefused: e.resolutionRefused,
        unpersistable: e.unpersistable,
      })),
    hasUnsaved: () => [...entries.values()].some((e) => e.status !== 'saved' || !!e.unknown),
    unknownIds: () => [...entries.values()].filter((e) => e.unknown).map((e) => e.id),
    async idle() {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
    dispose() {
      disposed = true;
    },
    isDisposed: () => disposed,
  };
  return api;
};
