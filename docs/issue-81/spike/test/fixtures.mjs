// Issue #81 Phase 81.1 / 81.1.1: synthetic fixtures for the Node tests (no real data).
import { randomUUID } from 'node:crypto';
import { createServerModel } from '../lib/serverModel.mjs';

export const SOP_CLASS_CR = '1.2.840.10008.5.1.4.1.1.1';
export const ROOT = '1.2.826.0.1.3680043.10.9999.81.20';
export const FP = `v1:${'a'.repeat(64)}`;
export const FP2 = `v1:${'b'.repeat(64)}`;

export const ruler = (sop, over = {}) => ({
  schemaVersion: 1, kind: 'ruler',
  image: { sopInstanceUid: sop, sopClassUid: SOP_CLASS_CR, frame: null },
  geometry: { points: [[10.5, 20.25], [100.125, 80]] },
  label: { expression: '{length}', position: null },
  style: { colour: '#ffff80' },
  ...over,
});

export const doctorA = { sub: 'synthetic-doctor-a', roles: ['doctor'] };
export const doctorB = { sub: 'synthetic-doctor-b', roles: ['doctor'] };

/** A server with one ACTIVE project, a patient, a Series and three images. */
export function world(options) {
  const server = createServerModel(options);
  const { db } = server;
  const scope = { projectId: randomUUID(), patientId: randomUUID(), seriesId: randomUUID() };
  db.projects.set(scope.projectId, { status: 'ACTIVE', datasetFrozen: false });
  db.patients.set(scope.patientId, { trashed: false });
  db.series.set(scope.seriesId, { patientId: scope.patientId });
  db.projectSeries.add(`${scope.projectId}|${scope.seriesId}`);
  const images = [1, 2, 3].map((n) => {
    const id = randomUUID();
    const row = { seriesId: scope.seriesId, sopInstanceUid: `${ROOT}.3.${n}`, sopClassUid: SOP_CLASS_CR, rows: 256, columns: 256, numberOfFrames: null, fileSha256: String(n).repeat(64), broken: false };
    db.images.set(id, row);
    return { id, ...row };
  });
  const put = (ctx, over = {}) => {
    const patientImageId = over.patientImageId ?? images[0].id;
    return server.put(ctx, scope, {
      id: over.id ?? randomUUID(), mutationId: over.mutationId ?? randomUUID(), expectedRevision: over.expectedRevision ?? 0,
      patientImageId, representation: over.representation ?? ruler(images[0].sopInstanceUid),
      imageFingerprint: over.imageFingerprint ?? FP,
      // F1 (81.1.1): the file version the client loaded (default: the stored one).
      imageSha256: over.imageSha256 ?? images.find((i) => i.id === patientImageId)?.fileSha256 ?? '0'.repeat(64),
    });
  };
  return { server, db, scope, images, put };
}
