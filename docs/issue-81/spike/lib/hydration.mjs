// Issue #81 spike: the pure part of restoring stored annotations into one
// load (DESIGN-81.md §8.3). No dwv, no DOM: testable in Node.
//
// F4 (Phase 81.1.1): every record is validated on its own and refused on its
// own. Nothing about one record (a malformed id, a bad shape, an exception
// while reading it) can stop another record from being restored.
import { isSha256, isUuid, trackingUidFor, validateRecord } from './codec.mjs';

const FINGERPRINT = /^v1:[0-9a-f]{64}$/;
/** A printable, bounded id for a refusal report (never the raw value of a malformed record). */
const reportId = (r) => (isUuid(r?.id) ? r.id : null);

/**
 * Decides, per record, whether it may be restored into this load.
 * `load`: {
 *   imageFacts(sop) -> { sopInstanceUid, sopClassUid, rows, columns } | undefined,
 *   sliceUids: Set of SOP Instance UIDs in the verified volume,
 *   imageIdBySop, fingerprintBySop, sha256BySop: Map (what was actually loaded),
 *   boundIds: Set of ids already shown in this load,
 * }
 * Returns { accepted: [{ id, rep, trackingUid, record }], refused: [{ id, code }] }.
 */
export function planHydration(records, load) {
  const accepted = [];
  const refused = [];
  const list = Array.isArray(records) ? records : [];
  const count = new Map();
  for (const r of list) if (isUuid(r?.id)) count.set(r.id, (count.get(r.id) ?? 0) + 1);
  for (const r of list) {
    let code = null;
    try {
      code = refusal(r, load, count);
    } catch {
      code = 'unreadable';
    }
    if (code) refused.push({ id: reportId(r), code });
    else accepted.push({ id: r.id, rep: r.representation, trackingUid: trackingUidFor(r.id), record: r });
  }
  return { accepted, refused };
}

function refusal(r, load, count) {
  if (!r || typeof r !== 'object') return 'badRecord';
  if (!isUuid(r.id)) return 'badId';
  // An id listed twice breaks the server's invariant: every copy is refused.
  if (count.get(r.id) > 1 || load.boundIds.has(r.id)) return 'duplicate';
  if (!isUuid(r.patientImageId) || !isSha256(r.imageSha256) || !FINGERPRINT.test(r.imageFingerprint ?? '')) return 'badRecord';
  const rep = r.representation;
  const sop = rep?.image?.sopInstanceUid;
  const facts = typeof sop === 'string' ? load.imageFacts(sop) : undefined;
  const valid = validateRecord(rep, facts);
  if (!valid.ok) return valid.code;
  if (!load.sliceUids.has(sop) || !facts) return 'imageNotLoaded';
  if (load.imageIdBySop.get(sop) !== r.patientImageId) return 'imageIdMismatch';
  if (facts.sopClassUid !== rep.image.sopClassUid) return 'imageIdentityMismatch';
  if (load.fingerprintBySop.get(sop) !== r.imageFingerprint) return 'fingerprintMismatch';
  // F1: the bytes on screen are not the file version the annotation was drawn on.
  if (load.sha256BySop.get(sop) !== r.imageSha256) return 'imageVersionMismatch';
  if (r.imageChanged) return 'imageChanged';
  return null;
}

/**
 * F3: what to draw for one load, given the server's list and the queue's
 * local drafts for the same (subject, scope). A local draft always wins over
 * the server's version of the same id (it is newer, or possibly committed);
 * a local delete hides the server's row; a local create the server does not
 * list yet is drawn. Returns { records, local: [id], hidden: [id] }.
 */
export function mergeForHydration(serverItems, drafts) {
  const byId = new Map(drafts.map((d) => [d.id, d]));
  const records = [];
  const local = [];
  const hidden = [];
  for (const item of serverItems) {
    const d = byId.get(item?.id);
    if (!d) { records.push(item); continue; }
    byId.delete(item.id);
    if (!d.desired) { records.push(item); continue; }
    if (d.desired.deleted) { hidden.push(item.id); continue; }
    records.push({ ...item, ...d.desired.payload, local: true });
    local.push(item.id);
  }
  for (const d of byId.values()) {
    if (d.desired && !d.desired.deleted) { records.push({ id: d.id, ...d.desired.payload, local: true }); local.push(d.id); }
  }
  return { records, local, hidden };
}
