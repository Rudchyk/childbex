import { migrations } from './index';

const expectedNames = [
  '202609280000-baseline-schema',
  '202609281200-patient-image-dicom-metadata',
  '202609291200-study-series',
  '202609301200-patient-image-instance-indexes',
  '202609301800-patient-image-sop-unique',
  '202609302000-review-status-uncertain',
  '202609302010-review-semantics-schema',
  '202609302020-review-state-required',
  '202609302100-review-completion-series-scope',
  '202610010000-drop-patient-image-clusters',
  '202610020000-dataset-snapshots',
  '202610050000-series-review-completions',
  '202611300000-review-vote-revision',
  '202612030000-research-project-foundation',
  '202612040000-project-completion-references',
  '202612040100-project-snapshot-attribution',
  '202612110000-project-completion-order',
  '202612110100-project-patient-protection',
  '202612130000-project-archive-race-hardening',
  '202612140000-project-image-annotations',
  '202612180000-project-import-intent',
  '202612190000-project-linked-physical-immutability',
];

describe('combined #81 and #101 migration registry', () => {
  const names = migrations.map(({ name }) => name);

  it('contains the exact combined membership with unique, ordered identifiers', () => {
    expect(names).toEqual(expectedNames);
    expect(names).toHaveLength(22);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
    expect(names.every((name) => /^\d{12}-[a-z0-9-]+$/.test(name))).toBe(true);
  });

  it('places #81 before both irreversible #101 migrations', () => {
    expect(names.slice(-3)).toEqual([
      '202612140000-project-image-annotations',
      '202612180000-project-import-intent',
      '202612190000-project-linked-physical-immutability',
    ]);
    expect(migrations.slice(-2).every(({ down }) => down === undefined)).toBe(
      true
    );
  });

  it('identifies the exact historical prefix ending at #81', () => {
    const end = names.indexOf('202612140000-project-image-annotations');
    expect(end).toBe(19);
    expect(names.slice(0, end + 1)).toEqual(expectedNames.slice(0, 20));
    expect(names.slice(0, end + 1)).not.toContain(
      '202612180000-project-import-intent'
    );
    expect(names.slice(0, end + 1)).not.toContain(
      '202612190000-project-linked-physical-immutability'
    );
  });
});
