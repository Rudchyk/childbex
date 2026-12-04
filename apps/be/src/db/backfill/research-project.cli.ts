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
  try {
    if (audit || !options.apply) {
      const report = await readProjectBackfillPreflight(sequelize, manifest);
      output(report, options.reportPath);
      return report.mode === 'rejected' ? 1 : 0;
    }
    const outcome = await applyProjectBackfill(sequelize, manifest);
    output(outcome, options.reportPath);
    return 0;
  } catch (error) {
    if (error instanceof ProjectBackfillPreconditionError) {
      output(error.report, options.reportPath);
      return 1;
    }
    // Database errors may include clinical text in their message or SQL.
    // Report only the SQLSTATE/constraint, never raw values or query text.
    const pg = error as { parent?: { code?: string; constraint?: string } };
    console.error(
      `Research Project backfill failed; transaction rolled back. ` +
        `SQLSTATE=${pg.parent?.code ?? 'unknown'} ` +
        `constraint=${pg.parent?.constraint ?? 'unknown'}`
    );
    return 1;
  }
};
