import {
  PatientImageReviewVoteTypes,
  ProjectSeriesProvenance,
  ResearchProjectStatus,
  type ProjectImageReviewVoteRecord,
  type ProjectSeriesRecord,
  type ResearchProjectRecord,
} from '@libs/schemas';
import { migrations } from './migrations';

/** Two projects intentionally share the same physical Series and image.
 * These are invented UUIDs and names; no source DICOM or patient data. */
const seriesId = '10000000-0000-4000-8000-000000000003';
const imageId = '10000000-0000-4000-8000-000000000005';
const now = '2026-12-03T00:00:00.000Z';
const project = (
  id: string,
  slug: string,
  name: string
): ResearchProjectRecord => ({
  id,
  slug,
  name,
  description: null,
  status: ResearchProjectStatus.ACTIVE,
  createdAt: now,
  updatedAt: now,
});
const projects = [
  project('20000000-0000-4000-8000-000000000001', 'synthetic-a', 'Synthetic A'),
  project('20000000-0000-4000-8000-000000000002', 'synthetic-b', 'Synthetic B'),
];
const memberships: ProjectSeriesRecord[] = projects.map(({ id }) => ({
  projectId: id,
  seriesId,
  addedById: 'tester',
  addedByName: 'Tester',
  addedAt: now,
  provenance: ProjectSeriesProvenance.INITIAL,
}));
const votes: ProjectImageReviewVoteRecord[] = projects.map(({ id }, index) => ({
  id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  projectId: id,
  seriesId,
  patientImageId: imageId,
  reviewerId: 'same-reviewer',
  reviewerName: 'Tester',
  vote:
    index === 0
      ? PatientImageReviewVoteTypes.NORMAL
      : PatientImageReviewVoteTypes.ABNORMAL,
  comment: null,
  revision: 1,
  createdAt: now,
  updatedAt: now,
}));

describe('research project foundation (DB-free)', () => {
  it('registers the irreversible additive migration after the existing ledger', () => {
    const names = migrations.map(({ name }) => name);
    const previous = '202611300000-review-vote-revision';
    const foundation = '202612030000-research-project-foundation';
    const references = '202612040000-project-completion-references';
    const ordering = '202612110000-project-completion-order';
    expect(names).toEqual(
      expect.arrayContaining([previous, foundation, references, ordering])
    );
    expect(names.indexOf(foundation)).toBeGreaterThan(names.indexOf(previous));
    expect(names.indexOf(references)).toBeGreaterThan(
      names.indexOf(foundation)
    );
    expect(names.indexOf(ordering)).toBeGreaterThan(names.indexOf(references));
    expect(
      migrations.find(({ name }) => name === foundation)?.down
    ).toBeUndefined();
    expect(
      migrations.find(({ name }) => name === references)?.down
    ).toBeUndefined();
    expect(
      migrations.find(({ name }) => name === ordering)?.down
    ).toBeUndefined();
  });

  it('represents independent clinical votes over one archive Series', () => {
    expect(new Set(memberships.map(({ seriesId }) => seriesId))).toEqual(
      new Set([seriesId])
    );
    expect(new Set(votes.map(({ patientImageId }) => patientImageId))).toEqual(
      new Set([imageId])
    );
    expect(new Set(votes.map(({ projectId }) => projectId)).size).toBe(2);
    expect(votes.map(({ vote }) => vote)).toEqual([
      PatientImageReviewVoteTypes.NORMAL,
      PatientImageReviewVoteTypes.ABNORMAL,
    ]);
    expect(votes.map(({ revision }) => revision)).toEqual([1, 1]);
  });
});
