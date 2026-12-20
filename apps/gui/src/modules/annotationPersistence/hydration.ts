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
 *   or listed as not kept so the user is told. It is drawn again only on
 *   the same image it was drawn on (F17: image id, SOP identity, fingerprint,
 *   SHA-256); otherwise it stays in memory and is reported as not shown.
 * - A live acknowledged annotation the list omits entirely (81.3b) is never
 *   silently hidden: if it was acknowledged while the request was pending,
 *   the list is requested again (the first answer may predate the commit);
 *   if it is omitted by a list requested after its acknowledgement, it was
 *   deleted elsewhere: not resurrected, and reported.
 * - A listed record is reconciled with the state the queue last had
 *   acknowledged (F18): an older listed revision is never drawn over it, an
 *   acknowledged deletion is never resurrected, and the same revision with
 *   other content fails closed.
 */
import {
  parseAnnotationView,
  samePayload,
  type AnnotationScope,
  type AnnotationView,
} from './apiContract';
import type { LoadIndex, UnpersistableBinding } from './imageIdentity';
import {
  trackingUidFor,
  validateRepresentation,
  type AnnotationRepresentation,
} from './representation';
import type { AcknowledgedState, Draft, LiveAcknowledged, SaveQueue } from './saveQueue';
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
  /** F17: the image it was drawn on (null: unknown, never shown on another load). */
  readonly binding: UnpersistableBinding | null;
}

/**
 * F17: why a "not saved" local geometry cannot be shown on this load, or
 * null when this load shows exactly the image it was drawn on. A matching
 * SOP Instance UID alone is never enough: the image id, the SOP Class, the
 * fingerprint and the SHA-256 of the bytes must all be the same.
 */
export const unsavedBindingRefusal = (unsaved: UnsavedLocal, load: LoadIndex): string | null => {
  const b = unsaved.binding;
  if (!b) return 'bindingMissing';
  if (unsaved.representation.image.sopInstanceUid !== b.sopInstanceUid) return 'imageIdentityMismatch';
  const now = load.binding(b.sopInstanceUid);
  if (!now.ok) return now.code;
  if (now.value.patientImageId !== b.patientImageId) return 'imageIdMismatch';
  const facts = load.imageFacts(b.sopInstanceUid);
  if (!facts || facts.sopClassUid !== b.sopClassUid || unsaved.representation.image.sopClassUid !== b.sopClassUid)
    return 'imageIdentityMismatch';
  if (now.value.imageFingerprint !== b.imageFingerprint) return 'fingerprintMismatch';
  if (now.value.imageSha256 !== b.imageSha256) return 'imageVersionMismatch';
  return null;
};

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
  /** F18: listed records older than the acknowledged state (drawn from it, or hidden if deleted). */
  readonly superseded: string[];
  /** F18: listed records that contradict the acknowledged state at the same revision. */
  readonly contradicted: { id: string; code: 'revisionContradiction' }[];
  /** 81.3b: acknowledged before the list was requested and not in it: deleted elsewhere. */
  readonly removed: { id: string; code: 'notListed' }[];
  /** 81.3b: acknowledged after the list was requested and not in it: drawn from the acknowledged state. */
  readonly unconfirmed: string[];
}

/** 81.3b: live acknowledged annotations that are neither listed nor drafts. */
export const omittedAcknowledged = (
  serverItems: readonly unknown[],
  drafts: readonly Draft[],
  live: readonly LiveAcknowledged[]
): LiveAcknowledged[] => {
  const known = new Set<string | null>([...serverItems.map(reportId), ...drafts.map((d) => d.id)]);
  return live.filter((a) => !known.has(a.id));
};

/**
 * F18: what to do with a listed record given the queue's acknowledged state.
 * 'server': plan the listed record (newer, equal and identical, or unknown).
 */
const reconcileListed = (
  item: unknown,
  ack: AcknowledgedState | undefined
): 'server' | 'superseded' | 'contradicted' => {
  if (!ack || ack.revision < 1 || !isObject(item) || !Number.isInteger(item.revision)) return 'server';
  const revision = item.revision as number;
  if (revision > ack.revision) return 'server';
  if (revision < ack.revision) return 'superseded';
  const consistent = ack.deleted
    ? item.deleted === true
    : item.deleted === false &&
      samePayload(ack.payload, {
        patientImageId: item.patientImageId,
        imageSha256: item.imageSha256,
        imageFingerprint: item.imageFingerprint,
        calibrationBasis: item.calibrationBasis,
        representation: item.representation,
      });
  return consistent ? 'server' : 'contradicted';
};

/**
 * What to draw for one load, given the server's list, the queue's drafts
 * for the same (subject, scope) and (F18) the states the queue last had
 * acknowledged. The server's copy never overwrites a draft or a newer
 * acknowledged state.
 */
export const mergeForHydration = (
  serverItems: readonly unknown[],
  drafts: readonly Draft[],
  acknowledged: (id: string) => AcknowledgedState | undefined = () => undefined,
  /** 81.3b: the queue's live acknowledged annotations and its mark when the list was requested. */
  { live = [], requestedAt = 0 }: { live?: readonly LiveAcknowledged[]; requestedAt?: number } = {}
): HydrationMerge => {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const candidates: HydrationCandidate[] = [];
  const local: string[] = [];
  const hidden: string[] = [];
  const unsaved: UnsavedLocal[] = [];
  const notKept: { id: string; code: string }[] = [];
  const superseded: string[] = [];
  const contradicted: { id: string; code: 'revisionContradiction' }[] = [];
  const fromDraft = (d: Draft, listed: boolean) => {
    if (d.unpersistable) {
      // F8: the latest local state could not be stored; it is newer than the server's.
      if (listed) hidden.push(d.id);
      // F22: deleted without saving: nothing to draw, and its entry says so.
      if (d.unpersistable.deleted) return true;
      if (d.unpersistable.local) {
        unsaved.push({
          id: d.id,
          code: d.unpersistable.code,
          representation: d.unpersistable.local,
          binding: d.unpersistable.binding,
        });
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
  const fromServer = (item: unknown, id: string | null) => {
    const ack = id ? acknowledged(id) : undefined;
    const decision = reconcileListed(item, ack);
    if (!id || !ack || decision === 'server') {
      candidates.push({ origin: 'server', record: item });
    } else if (decision === 'contradicted') {
      contradicted.push({ id, code: 'revisionContradiction' });
    } else {
      // An older listed revision: the acknowledged state is drawn, or nothing if deleted.
      superseded.push(id);
      if (ack.deleted || !ack.payload) hidden.push(id);
      else candidates.push({ origin: 'local', record: { id, ...ack.payload } });
    }
  };
  for (const item of serverItems) {
    const id = reportId(item);
    const d = id ? byId.get(id) : undefined;
    if (d) byId.delete(d.id);
    if (!d || !fromDraft(d, true)) fromServer(item, id);
  }
  for (const d of byId.values()) fromDraft(d, false);
  const removed: { id: string; code: 'notListed' }[] = [];
  const unconfirmed: string[] = [];
  for (const { id, at } of omittedAcknowledged(serverItems, drafts, live)) {
    const ack = acknowledged(id);
    if (!ack || ack.deleted || !ack.payload) continue;
    if (at <= requestedAt) {
      removed.push({ id, code: 'notListed' });
      continue;
    }
    unconfirmed.push(id);
    candidates.push({ origin: 'local', record: { id, ...ack.payload } });
  }
  return { candidates, local, hidden, unsaved, notKept, superseded, contradicted, removed, unconfirmed };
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
      /** "Not saved" local states drawn again on the same image (F8, F17). */
      unsaved: UnsavedLocal[];
      notKept: { id: string; code: string }[];
      /** F17: "not saved" local states kept in memory that this load cannot show. */
      notShown: { id: string; code: string }[];
      /** F18: listed records older than the acknowledged state. */
      superseded: string[];
      /** 81.3b: saved here before, no longer on the server (deleted elsewhere): not drawn. */
      removed: { id: string; code: 'notListed' }[];
      /** 81.3b: committed, but missing from every list requested so far: drawn from the acknowledged state. */
      unconfirmed: string[];
      /** Server records now "saved" in the queue at their revision. */
      adopted: string[];
      /**
       * F18: drawn by the viewer but not adopted (local state appeared during
       * the draw step): never reported as restored; shown with their queue status.
       */
      notAdopted: { id: string; code: 'adoptRefused' }[];
    };

export type ListResult =
  | { kind: 'ok'; items: unknown[] }
  | { kind: 'failed'; code: string }
  | { kind: 'notSent'; code: 'SESSION_CHANGED' | 'QUEUE_DISCARDED' };

export interface ListTransport {
  /** `isLive` (F16): false once the queue is discarded; checked before the fetch. */
  list(scope: AnnotationScope, subject: string, isLive?: () => boolean): Promise<ListResult>;
}

/** How often a list that may predate an acknowledgement is requested again. */
export const MAX_LIST_REQUESTS = 3;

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
  let requestedAt: number;
  for (let request = 1; ; request++) {
    requestedAt = queue.ackMark();
    try {
      listed = await transport.list(queue.scope, queue.subject, () => !queue.isDisposed());
    } catch {
      listed = { kind: 'failed', code: 'NETWORK' };
    }
    if (queue.isDisposed() || !isCurrent()) return { status: 'stale' };
    if (listed.kind !== 'ok') return { status: 'listFailed', code: listed.code };
    // 81.3b: acknowledged while this request was pending and not in its
    // answer: the answer may predate the commit. Only a list requested after
    // the acknowledgement tells whether the annotation still exists.
    const mark = requestedAt;
    const ambiguous = omittedAcknowledged(listed.items, queue.drafts(), queue.liveAcknowledged()).some(
      (a) => a.at > mark
    );
    if (!ambiguous || request >= MAX_LIST_REQUESTS) break;
  }
  // Everything below is synchronous: the queue cannot change between the
  // reconciliation with its acknowledged states and the adoption (F18).
  const merged = mergeForHydration(listed.items, queue.drafts(), (id) => queue.acknowledged(id), {
    live: queue.liveAcknowledged(),
    requestedAt,
  });
  const plan = planHydration(merged.candidates, load);
  const refused: RefusedRecord[] = [
    ...merged.contradicted.map((c) => ({ id: c.id, code: c.code, origin: 'server' as const })),
    ...plan.refused,
  ];
  // A server record the queue would not adopt is not drawn (it would replace local state).
  const toDraw = plan.accepted.filter((a) => {
    if (a.origin !== 'server' || (a.view && queue.canAdopt(a.view))) return true;
    refused.push({ id: a.id, code: 'adoptRefused', origin: a.origin });
    return false;
  });
  const drawIds = new Set(toDraw.map((a) => a.id));
  let built: BuildResult;
  try {
    built = build(toDraw);
  } catch {
    built = { restored: [], refused: toDraw.map((a) => ({ id: a.id, code: 'dwvMismatch' })) };
  }
  const drawn = new Set([...new Set(built.restored)].filter((id) => drawIds.has(id)));
  for (const a of toDraw) {
    if (drawn.has(a.id)) continue;
    const code = built.refused.find((r) => r.id === a.id)?.code ?? 'dwvMismatch';
    refused.push({ id: a.id, code, origin: a.origin });
  }
  const adopted: string[] = [];
  const notAdopted: { id: string; code: 'adoptRefused' }[] = [];
  for (const a of toDraw) {
    if (a.origin !== 'server' || !a.view || !drawn.has(a.id)) continue;
    if (queue.adopt(a.view)) adopted.push(a.id);
    else notAdopted.push({ id: a.id, code: 'adoptRefused' });
  }
  const notAdoptedIds = new Set(notAdopted.map((n) => n.id));
  // F17: a "not saved" geometry is drawn again only on the image it was drawn on.
  const unsaved: UnsavedLocal[] = [];
  const notShown: { id: string; code: string }[] = [];
  for (const u of merged.unsaved) {
    const code = unsavedBindingRefusal(u, load);
    if (code) notShown.push({ id: u.id, code });
    else unsaved.push(u);
  }
  return {
    status: 'hydrated',
    restored: toDraw.map((a) => a.id).filter((id) => drawn.has(id) && !notAdoptedIds.has(id)),
    refused,
    local: merged.local,
    hidden: merged.hidden,
    unsaved,
    notKept: merged.notKept,
    notShown,
    superseded: merged.superseded,
    removed: merged.removed,
    unconfirmed: merged.unconfirmed,
    adopted,
    notAdopted,
  };
};
