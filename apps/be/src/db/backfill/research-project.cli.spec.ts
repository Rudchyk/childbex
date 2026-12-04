import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sequelize } from 'sequelize';
import { runResearchProjectCli } from './research-project.cli';
import {
  applyProjectBackfill,
  readProjectBackfillPreflight,
  type ProjectBackfillOutcome,
  type ProjectBackfillReport,
} from './research-project.backfill';

jest.mock('./research-project.backfill', () => ({
  ...jest.requireActual('./research-project.backfill'),
  applyProjectBackfill: jest.fn(),
  readProjectBackfillPreflight: jest.fn(),
}));

const report = {
  projectId: 'b5fe265d-f5c2-5f20-b59d-46ec9cb325fd',
  projectSlug: 'pediatric-bronchiectasis',
  manifestSha256: 'a'.repeat(64),
  mode: 'ready',
  source: {},
  target: {},
  exceptions: {},
  snapshots: { attributed: 0, unattributedLegacy: 0 },
} as ProjectBackfillReport;
const outcome = {
  before: report,
  after: { ...report, mode: 'applied' },
  inserted: true,
} as ProjectBackfillOutcome;

describe('research project report output after database work', () => {
  let directory: string;
  let manifest: string;
  let database: Sequelize;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'childbex-98-cli-'));
    manifest = join(directory, 'synthetic-manifest.json');
    writeFileSync(
      manifest,
      JSON.stringify({ projectSlug: 'pediatric-bronchiectasis', series: [] })
    );
    database = {
      query: jest.fn().mockResolvedValue([{ name: 'synthetic_db' }]),
    } as unknown as Sequelize;
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(applyProjectBackfill).mockReset().mockResolvedValue(outcome);
    jest
      .mocked(readProjectBackfillPreflight)
      .mockReset()
      .mockResolvedValue(report);
  });

  afterEach(() => {
    errorLog.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  });

  const args = (manifestPath: string, reportPath?: string) => [
    '--manifest',
    manifestPath,
    '--expected-database',
    'synthetic_db',
    ...(reportPath ? ['--report', reportPath] : []),
  ];

  it('keeps an existing report file intact after a committed backfill', async () => {
    const reportPath = join(directory, 'existing-report.json');
    writeFileSync(reportPath, 'existing report');
    expect(
      await runResearchProjectCli(
        database,
        [...args(manifest, reportPath), '--apply'],
        false
      )
    ).toBe(3);
    expect(readFileSync(reportPath, 'utf8')).toBe('existing report');
    expect(applyProjectBackfill).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('Backfill committed; report output failed.')
    );
    expect(errorLog).not.toHaveBeenCalledWith(
      expect.stringContaining('rolled back')
    );
  });

  it('reports a stdout failure after a committed backfill without claiming rollback', async () => {
    const write = jest.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw new Error('synthetic output failure');
    });
    let exit: number;
    try {
      exit = await runResearchProjectCli(
        database,
        [...args(manifest), '--apply'],
        false
      );
    } finally {
      write.mockRestore();
    }
    expect(exit).toBe(3);
    expect(applyProjectBackfill).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('Backfill committed; report output failed.')
    );
  });

  it('distinguishes a read-only report conflict from a backfill attempt', async () => {
    const reportPath = join(directory, 'existing-preflight.json');
    writeFileSync(reportPath, 'existing report');
    expect(
      await runResearchProjectCli(database, args(manifest, reportPath), true)
    ).toBe(3);
    expect(readFileSync(reportPath, 'utf8')).toBe('existing report');
    expect(applyProjectBackfill).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining(
        'Read-only preflight completed; report output failed.'
      )
    );
  });
});
