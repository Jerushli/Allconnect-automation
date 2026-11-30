'use strict';
const { test, expect } = require('@playwright/test');
const { caseOutcome } = require('../scripts/concert-verdict');
const { displayedPrices, selectInstallationOption } = require('../src/main');

test('Concert currency keeps dollars and interprets summary decimal commas', () => {
  expect(displayedPrices('$45,00 $44,99 $0.00 $1,500.00 $1500')).toEqual([45, 44.99, 0, 1500, 1500]);
});

test('professional installation verifies the displayed price for a single available option', async ({ page }) => {
  await page.setContent('<label><input type="radio" name="itype">PRO_INSTALL - (install:$150.00)</label>');
  expect(await selectInstallationOption(page, 'professional_installation')).toContain('$150.00');
  await expect(page.locator('input')).toBeChecked();
});

test('reaching checkout alone cannot pass card, delay, or duplicate scenarios', () => {
  for (const id of ['K7','T1','S3','S4']) {
    expect(caseOutcome({caseId:id, status:'completed', orderSummaryReached:true}).verdict).not.toBe('PASS');
  }
});

test('the card lock requires three attempts and a visible lock', () => {
  const result = { caseId:'K17', observations:['K17'] };
  expect(caseOutcome(result).verdict).not.toBe('PASS');
  result.observations.push('K17Retried');
  expect(caseOutcome(result).verdict).toBe('PASS');
});
