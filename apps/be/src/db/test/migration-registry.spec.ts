import { migrations } from '../migrations';
import { selectTestMigrations } from './migration-registry';

describe('test-only canonical migration selection', () => {
  it('returns all 22 canonical migrations in order', () => {
    expect(selectTestMigrations({ mode: 'full' })).toEqual(migrations);
    expect(selectTestMigrations({ mode: 'full' })).toHaveLength(22);
  });

  it('selects the exact 20-entry #81 historical prefix', () => {
    const selected = selectTestMigrations({
      mode: 'through',
      name: '202612140000-project-image-annotations',
    });
    expect(selected).toEqual(migrations.slice(0, 20));
    expect(selected.map(({ name }) => name)).not.toContain(
      '202612180000-project-import-intent'
    );
    expect(selected.map(({ name }) => name)).not.toContain(
      '202612190000-project-linked-physical-immutability'
    );
  });

  it('selects the 19-entry project prefix before annotations', () => {
    const selected = selectTestMigrations({
      mode: 'through',
      name: '202612130000-project-archive-race-hardening',
    });
    expect(selected).toEqual(migrations.slice(0, 19));
  });

  it('preserves earlier historical targets and every preceding migration', () => {
    const selected = selectTestMigrations({
      mode: 'through',
      name: '202611300000-review-vote-revision',
    });
    expect(selected).toEqual(migrations.slice(0, 13));
  });

  it('rejects unknown, invalid and ambiguous selections', () => {
    for (const selection of [
      undefined,
      { mode: 'through', name: '202612140000-unknown' },
      { mode: 'through', name: '' },
      {
        mode: 'through',
        name: '202612140000-project-image-annotations',
        skip: 1,
      },
      { mode: 'full', name: '202611300000-review-vote-revision' },
      { mode: 'partial', name: '202611300000-review-vote-revision' },
    ])
      expect(() => selectTestMigrations(selection as never)).toThrow();
  });
});
