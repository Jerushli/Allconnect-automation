'use strict';

const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');

test('unified demo selects scenarios without requiring manual job credentials', async ({ page }) => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'websocket-demo.html'), 'utf8');
  await page.setContent(html);

  await expect(page.locator('#scenario option')).toHaveCount(7);
  await expect(page.locator('#start')).toBeVisible();
  await expect(page.locator('#job')).toHaveCount(0);
  await expect(page.locator('#ticket')).toHaveCount(0);
  await expect(page.locator('#events li')).toHaveCount(0);
});
