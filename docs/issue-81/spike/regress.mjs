// Issue #81 Phase 81.1.1: runs test/regressions.test.mjs against the Phase
// 81.1 reference modules (extracted read-only from Git at BASELINE) and
// against the corrected modules, and checks the expected outcome:
//   - corrected: every test passes;
//   - baseline: every finding F1–F6 has at least one failing "[Fn]" test
//     (the finding is demonstrated), and every "(guard)" test passes.
// Writes <outDir>/regressions-baseline.txt, regressions-corrected.txt and
// regressions.json. Exits non-zero if the expectation does not hold.
// Usage (repository root): node docs/issue-81/spike/regress.mjs <outDir>
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const BASELINE = 'ebb6c9d07ea7fa75cca302a36e77747b945fbb7c';
const HERE = import.meta.dirname;
const [outArg] = process.argv.slice(2);
if (!outArg) throw new Error('usage: node regress.mjs <outDir>');
const out = resolve(outArg);
const baselineLib = join(out, 'baseline-lib');
mkdirSync(baselineLib, { recursive: true });
for (const f of ['codec.mjs', 'serverModel.mjs', 'syncQueue.mjs', 'dwvBridge.mjs']) {
  const text = execFileSync('git', ['show', `${BASELINE}:docs/issue-81/spike/lib/${f}`], { cwd: HERE, encoding: 'utf8' });
  writeFileSync(join(baselineLib, f), text);
}

const run = (lib) => {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join(HERE, 'test', 'regressions.test.mjs')], {
    env: { ...process.env, ...(lib ? { SPIKE81_LIB: lib } : {}) }, encoding: 'utf8',
  });
  const results = [...r.stdout.matchAll(/^(not ok|ok) \d+ - (.+)$/gm)].map(([, s, name]) => ({ name: name.replace(/ #.*$/, ''), pass: s === 'ok' }));
  return { stdout: r.stdout, results };
};
// TAP names files by absolute path (plain, JSON-escaped or file URL): keep
// only the path below the spike or baseline folder. Refuse to write anything
// that still looks like a local absolute path.
const ABS = /(?:file:\/\/\/)?[A-Za-z]:(?:\\\\|\\|\/)(?:[^'"\s\\/]+(?:\\\\|\\|\/))*?(spike|baseline-lib)(?=\\\\|\\|\/)/g;
const scrub = (text) => {
  const clean = text.replace(ABS, '<$1>');
  const left = clean.match(/[A-Za-z]:(\\\\|\\|\/)(Users|playground)/i);
  if (left) throw new Error(`a local path survived scrubbing: ${left[0]}`);
  return clean;
};

const baseline = run(baselineLib);
const corrected = run(null);
writeFileSync(join(out, 'regressions-baseline.txt'), scrub(baseline.stdout));
writeFileSync(join(out, 'regressions-corrected.txt'), scrub(corrected.stdout));

const findings = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6'].map((f) => {
  const mine = (set) => set.filter((t) => t.name.startsWith(`[${f}]`));
  const b = mine(baseline.results);
  const c = mine(corrected.results);
  const demonstrated = b.filter((t) => !t.name.includes('(guard)') && !t.pass).length;
  return {
    finding: f,
    tests: c.length,
    correctedPass: c.filter((t) => t.pass).length,
    baselineFail: b.filter((t) => !t.pass).length,
    demonstrated,
    guardsPassOnBaseline: b.filter((t) => t.name.includes('(guard)')).every((t) => t.pass),
    perTest: c.map((t) => ({ name: t.name, corrected: t.pass ? 'PASS' : 'FAIL', baseline: b.find((x) => x.name === t.name)?.pass ? 'PASS' : 'FAIL' })),
  };
});
const ok = corrected.results.length > 0 && corrected.results.every((t) => t.pass) &&
  findings.every((f) => f.demonstrated > 0 && f.guardsPassOnBaseline && f.correctedPass === f.tests);
const summary = { baseline: BASELINE, ok, total: corrected.results.length, findings };
writeFileSync(join(out, 'regressions.json'), JSON.stringify(summary, null, 1));
for (const f of findings) {
  console.log(`${f.finding}: ${f.tests} tests; corrected ${f.correctedPass}/${f.tests} pass; baseline ${f.baselineFail} fail (${f.demonstrated} demonstrate the finding)`);
  for (const t of f.perTest) console.log(`   baseline ${t.baseline}  corrected ${t.corrected}  ${t.name}`);
}
console.log(ok ? 'EXPECTED: every finding demonstrated on the baseline and fixed in the corrected modules' : 'UNEXPECTED outcome');
process.exit(ok ? 0 : 1);
