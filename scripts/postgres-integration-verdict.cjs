/** Strict, DB-free evaluation of the canonical Jest campaign. */
'use strict';

const path = require('node:path');
const { REQUIRED_SUITES } = require('./postgres-integration-inventory.cjs');

const integer = (value) => Number.isSafeInteger(value) && value >= 0;

const evaluateReport = (
  report,
  required = REQUIRED_SUITES,
  root = path.resolve(__dirname, '..')
) => {
  const problems = [];
  const rows = [];
  if (!report || typeof report !== 'object' || Array.isArray(report))
    return {
      rows,
      problems: ['Jest result artifact is missing or malformed.'],
    };
  if (!Array.isArray(report.testResults))
    return { rows, problems: ['Jest result has no suite results.'] };
  const byFile = new Map();
  const actual = {
    passed: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    todo: 0,
    total: 0,
  };
  for (const result of report.testResults) {
    if (
      !result ||
      typeof result !== 'object' ||
      typeof result.name !== 'string' ||
      !path.isAbsolute(result.name) ||
      !Array.isArray(result.assertionResults)
    ) {
      problems.push('Malformed Jest suite result.');
      continue;
    }
    const file = path.relative(root, result.name).split(path.sep).join('/');
    if (file.startsWith('../') || path.isAbsolute(file)) {
      problems.push(`Jest suite result is outside the repository: ${file}.`);
      continue;
    }
    if (byFile.has(file))
      problems.push(`Duplicate Jest suite result: ${file}.`);
    byFile.set(file, result);
    if (!required.includes(file))
      problems.push(`Unexpected Jest suite result: ${file}.`);
    const row = { file, passed: 0, failed: 0, skipped: 0, seconds: 0 };
    for (const test of result.assertionResults) {
      if (!test || typeof test.status !== 'string') {
        problems.push(`${file}: malformed assertion result.`);
        continue;
      }
      if (test.status === 'passed') row.passed += 1;
      else if (test.status === 'failed') row.failed += 1;
      else if (
        ['pending', 'skipped', 'todo', 'disabled'].includes(test.status)
      ) {
        row.skipped += 1;
        if (test.status === 'todo') actual.todo += 1;
        else actual.pending += 1;
      } else problems.push(`${file}: unknown assertion status ${test.status}.`);
    }
    if (
      !integer(result.startTime) ||
      !integer(result.endTime) ||
      result.endTime < result.startTime
    )
      problems.push(`${file}: malformed timing.`);
    else
      row.seconds = Math.round((result.endTime - result.startTime) / 100) / 10;
    if (result.status !== 'passed')
      problems.push(`${file}: suite status is ${result.status}.`);
    if (row.failed) problems.push(`${file}: ${row.failed} failed test(s).`);
    if (row.skipped)
      problems.push(`${file}: ${row.skipped} skipped/pending/todo test(s).`);
    if (!row.passed) problems.push(`${file}: zero executed passing tests.`);
    actual.passed += row.passed;
    actual.failed += row.failed;
    actual.skipped += row.skipped;
    actual.total += result.assertionResults.length;
    rows.push(row);
  }
  for (const file of required)
    if (!byFile.has(file))
      problems.push(`Required suite did not run: ${file}.`);
  if (!actual.total) problems.push('Jest ran zero tests.');
  if (report.success !== true) problems.push('Jest did not report success.');
  for (const [key, expected] of [
    ['numTotalTestSuites', report.testResults.length],
    ['numPassedTestSuites', report.testResults.length],
    ['numPendingTestSuites', 0],
    ['numTotalTests', actual.total],
    ['numPassedTests', actual.passed],
    ['numFailedTests', actual.failed],
    ['numPendingTests', actual.pending],
    ['numTodoTests', actual.todo],
    ['numRuntimeErrorTestSuites', 0],
  ]) {
    if (!integer(report[key]) || report[key] !== expected)
      problems.push(`Jest counter ${key} is missing or inconsistent.`);
  }
  if (!integer(report.numFailedTestSuites) || report.numFailedTestSuites !== 0)
    problems.push('Jest failed-suite counter is missing or nonzero.');
  return { rows, problems };
};

const evaluateRun = ({
  report,
  required = REQUIRED_SUITES,
  root,
  runner,
  guard,
  cleanup,
}) => {
  const result = evaluateReport(report, required, root);
  if (!runner || runner.error || runner.signal || runner.status !== 0) {
    result.problems.push(
      `Jest process failed or was interrupted: ${
        runner?.error?.message ??
        runner?.signal ??
        runner?.status ??
        'not started'
      }.`
    );
  }
  if (
    !guard ||
    guard.problems?.length ||
    !Array.isArray(guard.installed) ||
    !Array.isArray(guard.connected)
  ) {
    result.problems.push(
      'Connection guard evidence is missing or refused a connection.'
    );
  } else {
    for (const file of required)
      if (!guard.installed.includes(file))
        result.problems.push(`Connection guard was not installed in ${file}.`);
    for (const file of required)
      if (!guard.connected.includes(file))
        result.problems.push(
          `No guarded PostgreSQL connection was observed in ${file}.`
        );
  }
  if (!cleanup || cleanup.ok !== true)
    result.problems.push('Scratch/session cleanup did not complete.');
  if (cleanup?.schemas?.length)
    result.problems.push('Scratch schemas remain after the campaign.');
  if (cleanup?.sessions?.length)
    result.problems.push('Scratch sessions remain after the campaign.');
  return result;
};

module.exports = { evaluateReport, evaluateRun };
