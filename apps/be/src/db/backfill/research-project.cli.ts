import { readFileSync, writeFileSync } from 'node:fs';
import { QueryTypes, type Sequelize } from 'sequelize';
import {
  applyProjectBackfill,
  ProjectBackfillPreconditionError,
  readProjectBackfillPreflight,
  type ProjectBackfillManifest,
  type ProjectBackfillReport,
} from './research-project.backfill';

export const researchProjectUsage =
  'Usage: node migrate.js <audit|backfill> research-project ' +
  '--manifest <private-json-file> --expected-database <name> ' +
  '[--report <new-json-file>] [--apply (backfill only)]';

interface CliOptions {
  manifestPath: string;
  expectedDatabase: string;
  reportPath?: string;
  apply: boolean;
}

const parseOptions = (args: string[], audit: boolean): CliOptions => {
  let manifestPath: string | undefined;
  let expectedDatabase: string | undefined;
  let reportPath: string | undefined;
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--apply' && !audit) {
      apply = true;
    } else if (flag === '--manifest' && args[i + 1]) {
      manifestPath = args[++i];
    } else if (flag === '--expected-database' && args[i + 1]) {
      expectedDatabase = args[++i];
    } else if (flag === '--report' && args[i + 1]) {
      reportPath = args[++i];
    } else {
      throw new Error(researchProjectUsage);
    }
  }
  if (
    !manifestPath ||
    !expectedDatabase ||
    !/^[a-z0-9_]+$/.test(expectedDatabase)
  ) {
    throw new Error(researchProjectUsage);
  }
  return { manifestPath, expectedDatabase, reportPath, apply };
};

const output = (value: ProjectBackfillReport | unknown, path?: string) => {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  if (path) writeFileSync(path, json, { flag: 'wx', mode: 0o600 });
  else process.stdout.write(json);
};

const reportOutput = (
  value: ProjectBackfillReport | unknown,
  path: string | undefined,
  phase: 'preflight' | 'rejected' | 'committed' | 'no-op'
): boolean => {
  try {
    output(value, path);
    return true;
  } catch {
    const state =
      phase === 'committed'
        ? 'Backfill committed'
        : phase === 'no-op'
        ? 'Backfill completed without changes'
        : phase === 'rejected'
        ? 'Backfill rejected without a confirmed commit'
        : 'Read-only preflight completed';
    console.error(
      `${state}; report output failed. Reconcile the database before retrying.`
    );
    return false;
  }
};

/** No PHI leaves the command: only counts, hashes, and exception categories. */
export const runResearchProjectCli = async (
  sequelize: Sequelize,
  args: string[],
  audit: boolean
): Promise<number> => {
  let options: CliOptions;
  try {
    options = parseOptions(args, audit);
  } catch {
    console.error(researchProjectUsage);
    return 2;
  }
  const [identity] = await sequelize.query<{ name: string }>(
    'SELECT current_database() AS name',
    { type: QueryTypes.SELECT }
  );
  if (identity.name !== options.expectedDatabase) {
    console.error(
      'Refusing Research Project backfill: database identity differs.'
    );
    return 2;
  }
  let manifest: ProjectBackfillManifest;
  try {
    manifest = JSON.parse(
      readFileSync(options.manifestPath, 'utf8')
    ) as ProjectBackfillManifest;
  } catch {
    console.error('Cannot read or parse the private Series manifest.');
    return 2;
  }
  if (audit || !options.apply) {
    try {
      const report = await readProjectBackfillPreflight(sequelize, manifest);
      if (!reportOutput(report, options.reportPath, 'preflight')) return 3;
      return report.mode === 'rejected' ? 1 : 0;
    } catch {
      console.error('Research Project read-only preflight failed.');
      return 1;
    }
  }
  let outcome: Awaited<ReturnType<typeof applyProjectBackfill>>;
  try {
    outcome = await applyProjectBackfill(sequelize, manifest);
  } catch (error) {
    if (error instanceof ProjectBackfillPreconditionError) {
      if (!reportOutput(error.report, options.reportPath, 'rejected')) return 3;
      return 1;
    }
    // Database errors may include clinical text in their message or SQL.
    // Report only the SQLSTATE/constraint, never raw values or query text.
    const pg = error as { parent?: { code?: string; constraint?: string } };
    console.error(
      `Research Project backfill failed before a confirmed commit; verify database state. ` +
        `SQLSTATE=${pg.parent?.code ?? 'unknown'} ` +
        `constraint=${pg.parent?.constraint ?? 'unknown'}`
    );
    return 1;
  }
  if (
    !reportOutput(
      outcome,
      options.reportPath,
      outcome.inserted ? 'committed' : 'no-op'
    )
  )
    return 3;
  return 0;
};
