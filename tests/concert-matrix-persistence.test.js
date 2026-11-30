const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { persistMatrixResult } = require('../scripts/run-concert-case-matrix');

test('matrix persists each result before the next case and keeps earlier results after failure', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'concert-matrix-'));
  try {
    const file = path.join(directory, 'matrix.json');
    const results = [];
    persistMatrixResult(file, results, { caseId: 'A3', status: 'failed' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).total).toBe(1);
    try { throw new Error('simulated case exception'); } catch {}
    persistMatrixResult(file, results, { caseId: 'A4', status: 'runner_error' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).results.map(row => row.caseId)).toEqual(['A3', 'A4']);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
