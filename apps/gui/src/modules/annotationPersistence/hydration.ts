/**
 * Issue #81: restoring stored annotations into one verified load
 * (DESIGN-81.md §8.2), and the server-state check of "Use saved version"
 * (F7). Pure except `hydrateSeries`, which awaits the list request; no dwv:
 * drawing is the viewer's `build` callback (81.3b).
 *
 * - Every record is validated on its own and refused on its own (F4): a
 *   malformed record, a duplicate or an exception while reading one never
 *   stops another record.
 * - Local drafts of the same (subject, scope) queue win over the server's
 *   copy (F3): a draft is drawn instead, a local delete hides the server's
 *   row, a local create the server does not list yet is drawn.
 * - A local state that cannot be stored ("not saved", OD-14) is never
 *   silently dropped (F8): it is returned to be drawn again as "not saved",
 *   or listed as not kept so the user is told.
 */
import {
  parseAnnotationView,
  type AnnotationScope,
  type AnnotationView,
} from './apiContract';
import type { LoadIndex } from './imageIdentity';
import {
  trackingUidFor,
  validateRepresentation,
  type AnnotationRepresentation,
} from './representation';
import type { Draft, SaveQueue } from './saveQueue';
import { isFingerprint, isObject, isSha256, isUuid } from './util';

/** A load as hydration sees it: the load index and the ids already shown in it. */
export interface HydrationLoad extends LoadIndex {
  readonly boundIds: ReadonlySet<string>;
}

/** A load index plus the annotation ids this load already shows. */
export const createHydrationLoad = (
  index: LoadIndex,
  boundIds: Iterable<string> = []
): HydrationLoad =>
  Object.freeze({
    sliceUids: index.sliceUids,
    imageFacts: index.imageFacts,
    binding: index.binding,
    boundIds: new Set(boundIds),
  });

/** One record to plan: the server's (unvalidated) or a local draft's. */
export type HydrationCandidate =
  | { readonly origin: 'server'; readonly record: unknown }
  | {
      readonly origin: 'local';
      readonly record: {
        readonly id: string;
        readonly patientImageId: string;
        readonly imageSha256: string;
        readonly imageFingerprint: string;
        readonly representation: AnnotationRepresentation;
      };
    };

export interface AcceptedRecord {
  readonly id: string;
  readonly origin: 'server' | 'local';
  readonly representation: AnnotationRepresentation;
  readonly trackingUid: string;
  /** The validated server view (origin 'server'), adopted once drawn. */
  readonly view: AnnotationView | null;
}

export interface RefusedRecord {
  /** null when the record's id itself is malformed (never echoed). */
  readonly id: string | null;
  readonly code: string;
  readonly origin: 'server' | 'local';
}

/** A "not saved" local state (F8): drawn again as not saved, or reported as not kept. */
export interface UnsavedLocal {
  readonly id: string;
  readonly code: string;
  readonly representation: AnnotationRepresentation;
}

const reportId = (record: unknown) =>
  isObject(record) && isUuid(record.id) ? record.id : null;

/**
 * Why one record cannot be shown in this load, or null. Checked against the
 * image actually loaded: SOP UIDs, the image id it was loaded from, the
 * SHA-256 of the bytes, the header fingerprint and the bounds (§4).
 */
export const recordRefusal = (
  record: unknown,
  load: LoadIndex,
  { origin = 'server', duplicate = false }: { origin?: 'server' | 'local'; duplicate?: boolean } = {}
): string | null => {
  if (!isObject(record)) return 'badRecord';
  if (!isUuid(record.id)) return 'badId';
  if (duplicate) return 'duplicate';
  // A listed record is a live, unpurged row with the full view fields.
  if (
    origin === 'server' &&
    (!Number.isInteger(record.revision) ||
      (record.revision as number) < 1 ||
      record.deleted !== false ||
      record.purged !== false ||
      typeof record.imageChanged !== 'boolean' ||
      typeof record.createdAt !== 'string' ||
      typeof record.updatedAt !== 'string' ||
      !(record.calibrationBasis === null || typeof record.calibrationBasis === 'string'))
  )
    return 'badRecord';
  if (!isUuid(record.patientImageId) || !isSha256(record.imageSha256) || !isFingerprint(record.imageFingerprint))
    return 'badRecord';
  const rep = record.representation;
  const sop = isObject(rep) && isObject(rep.image) ? rep.image.sopInstanceUid : undefined;
  const facts = typeof sop === 'string' ? load.imageFacts(sop) : undefined;
  const valid = validateRepresentation(rep, facts);
  if (!valid.ok) return valid.code;
  const uid = valid.value.image.sopInstanceUid;
  if (!load.sliceUids.has(uid) || !facts) return 'imageNotLoaded';
  const binding = load.binding(uid);
  if (!binding.ok) return binding.code;
  if (binding.value.patientImageId !== record.patientImageId) return 'imageIdMismatch';
  if (facts.sopClassUid !== valid.value.image.sopClassUid) return 'imageIdentityMismatch';
  if (binding.value.imageFingerprint !== record.imageFingerprint) return 'fingerprintMismatch';
  // F1: the bytes on screen are not the file version the annotation was drawn on.
  if (binding.value.imageSha256 !== record.imageSha256) return 'imageVersionMismatch';
  if (record.imageChanged === true) return 'imageChanged';
  return null;
};

/** Decides, per record, whether it may be restored into this load. */
export const planHydration = (
  candidates: readonly HydrationCandidate[],
  load: HydrationLoad
): { accepted: AcceptedRecord[]; refused: RefusedRecord[] } => {
  const accepted: AcceptedRecord[] = [];
  const refused: RefusedRecord[] = [];
  const count = new Map<string, number>();
  const idOf = (c: HydrationCandidate) => {
    try {
      return reportId(c.record);
    } catch {
      return null;
    }
  };
  for (const c of candidates) {
    const id = idOf(c);
    if (id) count.set(id, (count.get(id) ?? 0) + 1);
  }
  for (const c of candidates) {
    let code: string | null;
    let id: string | null = null;
    try {
      id = idOf(c);
      // An id listed twice breaks the server's invariant: every copy is refused.
      const duplicate = !!id && ((count.get(id) ?? 0) > 1 || load.boundIds.has(id));
      code = recordRefusal(c.record, load, { origin: c.origin, duplicate });
    } catch {
      code = 'unreadable';
    }
    if (code || !id) {
      refused.push({ id, code: code ?? 'badId', origin: c.origin });
      continue;
    }
    const view = c.origin === 'server' ? parseAnnotationView(c.record) : null;
    if (c.origin === 'server' && !view) {
      refused.push({ id, code: 'badRecord', origin: c.origin });
      continue;
    }
    const representation = (c.record as { representation: AnnotationRepresentation }).representation;
    accepted.push({
      id,
      origin: c.origin,
      representation: structuredClone(representation),
      trackingUid: trackingUidFor(id),
      view,
    });
  }
  return { accepted, refused };
};

export interface HydrationMerge {
  readonly candidates: HydrationCandidate[];
  /** Ids drawn from a local draft instead of the server. */
  readonly local: string[];
  /** Server rows hidden by a local delete or a "not saved" state. */
  readonly hidden: string[];
  /** "Not saved" local states to draw again, as not saved (F8). */
  readonly unsaved: UnsavedLocal[];
  /** "Not saved" local states that cannot be drawn: the user is told (F8). */
  readonly notKept: { id: string; code: string }[];
}

/**
 * What to draw for one load, given the server's list and the queue's drafts
 * for the same (subject, scope). The server's copy never overwrites a draft.
 */
export const mergeForHydration = (serverItems: readonly unknown[], drafts: readonly Draft[]): HydrationMerge => {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const candidates: HydrationCandidate[] = [];
  const local: string[] = [];
  const hidden: string[] = [];
  const unsaved: UnsavedLocal[] = [];
  const notKept: { id: string; code: string }[] = [];
  const fromDraft = (d: Draft, listed: boolean) => {
    if (d.unpersistable) {
      // F8: the latest local state could not be stored; it is newer than the server's.
      if (listed) hidden.push(d.id);
      if (d.unpersistable.local) {
        unsaved.push({ id: d.id, code: d.unpersistable.code, representation: d.unpersistable.local });
      } else {
        notKept.push({ id: d.id, code: d.unpersistable.code });
      }
      return true;
    }
    if (!d.desired) return false;
    if (d.desired.deleted) {
      if (listed) hidden.push(d.id);
      return true;
    }
    candidates.push({ origin: 'local', record: { id: d.id, ...d.desired.payload } });
    local.push(d.id);
    return true;
  };
  for (const item of serverItems) {
    const id = reportId(item);
    const d = id ? byId.get(id) : undefined;
    if (!d) {
      candidates.push({ origin: 'server', record: item });
      continue;
    }
    byId.delete(d.id);
    if (!fromDraft(d, true)) candidates.push({ origin: 'server', record: item });
  }
  for (const d of byId.values()) fromDraft(d, false);
  return { candidates, local, hidden, unsaved, notKept };
};

/**
 * F7: the check "Use saved version" applies before the server's state is
 * drawn. A tombstone needs nothing drawn. A live state must name the image
 * and file version loaded now, the same SOP identity, geometry on the image
 * (OD-12) and pass the viewer's exact dwv rebuild (`rebuild`, 81.3b).
 * Returns null when the state may be applied, otherwise the refusal code.
 */
export const createServerStateCheck =
  ({
    load,
    rebuild,
  }: {
    load: LoadIndex;
    /** The viewer's exact rebuild check (dwv SR factory, `Object.is` per number): null or a code. */
    rebuild: (id: string, representation: AnnotationRepresentation) => string | null;
  }) =>
  (server: AnnotationView): string | null => {
    if (server.deleted) return null;
    const code = recordRefusal({ ...server, imageChanged: false }, load);
    if (code) return code;
    return server.representation ? rebuild(server.id, server.representation) : 'badRecord';
  };

/** What the viewer's draw step did with the accepted records. */
export interface BuildResult {
  readonly restored: readonly string[];
  readonly refused: readonly { id: string; code: string }[];
}

export type HydrationResult =
  | { status: 'stale' }
  | { status: 'listFailed'; code: string }
  | {
      status: 'hydrated';
      restored: string[];
      refused: RefusedRecord[];
      local: string[];
      hidden: string[];
      unsaved: UnsavedLocal[];
      notKept: { id: string; code: string }[];
      /** Server records now "saved" in the queue at their revision. */
      adopted: string[];
    };

export type ListResult =
  | { kind: 'ok'; items: unknown[] }
  | { kind: 'failed'; code: string }
  | { kind: 'notSent'; code: 'SESSION_CHANGED' };

export interface ListTransport {
  list(scope: AnnotationScope, subject: string): Promise<ListResult>;
}

/**
 * Restores one load (§8.2 steps 4–7): lists the caller's annotations for the
 * queue's own scope, drops the answer if the load was replaced meanwhile
 * (E3), merges the drafts, plans every record, lets the viewer draw the
 * accepted ones (`build`, no undo entry) and adopts the drawn server records.
 */
export const hydrateSeries = async ({
  transport,
  queue,
  load,
  isCurrent,
  build,
}: {
  transport: ListTransport;
  queue: SaveQueue;
  load: HydrationLoad;
  isCurrent: () => boolean;
  build: (accepted: readonly AcceptedRecord[]) => BuildResult;
}): Promise<HydrationResult> => {
  if (queue.isDisposed() || !isCurrent()) return { status: 'stale' };
  let listed: ListResult;
  try {
    listed = await transport.list(queue.scope, queue.subject);
  } catch {
    listed = { kind: 'failed', code: 'NETWORK' };
  }
  if (queue.isDisposed() || !isCurrent()) return { status: 'stale' };
  if (listed.kind !== 'ok') return { status: 'listFailed', code: listed.code };
  const merged = mergeForHydration(listed.items, queue.drafts());
  const plan = planHydration(merged.candidates, load);
  const acceptedIds = new Set(plan.accepted.map((a) => a.id));
  let built: BuildResult;
  try {
    built = build(plan.accepted);
  } catch {
    built = { restored: [], refused: plan.accepted.map((a) => ({ id: a.id, code: 'dwvMismatch' })) };
  }
  const restored = [...new Set(built.restored)].filter((id) => acceptedIds.has(id));
  const refused = [...plan.refused];
  const restoredSet = new Set(restored);
  for (const a of plan.accepted) {
    if (restoredSet.has(a.id)) continue;
    const code = built.refused.find((r) => r.id === a.id)?.code ?? 'dwvMismatch';
    refused.push({ id: a.id, code, origin: a.origin });
  }
  const adopted: string[] = [];
  for (const a of plan.accepted) {
    if (a.origin === 'server' && a.view && restoredSet.has(a.id) && queue.adopt(a.view)) adopted.push(a.id);
  }
  return {
    status: 'hydrated',
    restored,
    refused,
    local: merged.local,
    hidden: merged.hidden,
    unsaved: merged.unsaved,
    notKept: merged.notKept,
    adopted,
  };
};
