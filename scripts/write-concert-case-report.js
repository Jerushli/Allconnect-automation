'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const reportsDir = path.join(root, 'reports');
const matrices = fs.readdirSync(reportsDir)
  .filter(name => /^concert-case-matrix-.*\.json$/.test(name)).sort()
  .map(name => JSON.parse(fs.readFileSync(path.join(reportsDir, name), 'utf8')))
  .filter(matrix => matrix.results?.length);
const [baseline, ...updates] = matrices;
if (!baseline || baseline.results.length !== 61) throw new Error('Missing complete original baseline.');
const byId = new Map(baseline.results.map(result => [result.caseId, result]));
let combination;
for (const matrix of updates) for (const result of matrix.results) {
  if (result.caseId === 'P1+K1') combination = result;
  if (!byId.has(result.caseId)) continue;
  byId.set(result.caseId, result);
}

const { caseOutcome, baselineOutcome, clean } = require('./concert-verdict');

const results = [...byId.values()];
const passes = results.filter(result => caseOutcome(result).verdict === 'PASS').length;
const pending = results.length - passes;
const stages = new Map();
for (const result of results) {
  if (caseOutcome(result).verdict !== 'PASS') {
    const key = result.stage || 'Preflight';
    stages.set(key, (stages.get(key) || 0) + 1);
  }
}

const lines = [
  '# Concert simulator test report',
  '',
  '## Run summary',
  '',
  `- Original baseline covered ${baseline.total} cases. Latest recorded observations verify ${passes} of ${results.length}. The other ${pending} remain blocked or unverified.`,
  '- Each row uses the most recent saved run of that case. A stop passes only when its expected behavior was observed.',
  '- Matrix runs use synthetic inputs and close the headless case browser after each attempt.',
  process.env.CONCERT_SUITE_SUMMARY || '- See the latest Playwright run for project suite results.',
  process.env.CONCERT_CLI_SUMMARY || '- Earlier headed scenario 7 reached Order Summary and kept Chrome open. A separate Place Order click was dispatched. Final confirmation was unverified.',
  '',
  combination ? 'Combined P1 and K1 run ? ' + caseOutcome(combination).verdict + '. ' + caseOutcome(combination).actual : 'Combined P1 and K1 run pending.',
  '',
  '## Case-by-case results',
  '',
  '| Case | Expected outcome | Original-code baseline | Updated actual outcome and stage | Result |',
  '|---|---|---|---|---|'
];

for (const result of results) {
  const outcome = caseOutcome(result);
  const before = baseline.results.find(item => item.caseId === result.caseId);
  lines.push(`| ${clean(result.caseId)} | ${clean(result.expectedBehavior)} | ${clean(baselineOutcome(before))} | ${clean(outcome.actual)} | ${outcome.verdict} |`);
}

lines.push('', '## Remaining blockers', '');
if (!pending) lines.push('- None.');
else for (const [stage, count] of [...stages.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  lines.push(`- ${stage}: ${count} case(s) remain blocked or unverified.`);
}
lines.push(
  '',
  '## Call ID checks',
  '',
  '| Check | Result |',
  '|---|---|',
  '| Valid 10-digit Call ID | Passed the previously recorded live Basic Information entry and targeted validation test. |',
  '| Missing Call ID | Rejected by the previously recorded targeted validation test. |',
  '| Invalid Call ID length/format | Rejected by the previously recorded targeted validation tests. |',
  ''
);

fs.writeFileSync(path.join(root, 'TEST-REPORT.md'), `${lines.join('\n')}\n`);
console.log(`Wrote TEST-REPORT.md: ${results.length} rows, ${passes} verified, ${pending} blocked/unverified.`);
