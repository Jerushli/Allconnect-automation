'use strict';

const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');

test('demo deduplicates replay, resets on job change, and ignores stale sockets', async ({ page }) => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'websocket-demo.html'), 'utf8');
  await page.setContent(html);
  await page.evaluate(() => {
    window.demoSockets = [];
    window.WebSocket = class {
      constructor(url) { this.url = url; window.demoSockets.push(this); }
      close() {}
      deliver(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
    };
  });

  await page.locator('#job').fill('job-a');
  await page.locator('#ticket').fill('ticket-a');
  await page.locator('#connect').click();
  await page.evaluate(() => window.demoSockets[0].onopen());
  await page.evaluate(() => window.demoSockets[0].deliver({ jobId: 'job-a', sequence: 1, event: 'job.progress', progress: 20, message: 'Basic information completed' }));
  await page.evaluate(() => window.demoSockets[0].deliver({ jobId: 'job-a', sequence: 1, event: 'job.progress', progress: 20, message: 'Basic information completed' }));
  await expect(page.locator('#events li')).toHaveCount(1);

  await page.locator('#connect').click();
  await page.evaluate(() => window.demoSockets[1].onopen());
  await page.evaluate(() => window.demoSockets[1].deliver({ jobId: 'job-a', sequence: 1, event: 'job.progress', progress: 20, message: 'Basic information completed' }));
  await expect(page.locator('#events li')).toHaveCount(1);
  await page.evaluate(() => window.demoSockets[0].onclose());
  await expect(page.locator('#status')).toHaveText('connected');

  await page.locator('#job').fill('job-b');
  await page.locator('#ticket').fill('ticket-b');
  await page.locator('#connect').click();
  await expect(page.locator('#events li')).toHaveCount(0);
  await expect(page.locator('#progress')).toHaveJSProperty('value', 0);
  await expect(page.locator('#status')).toHaveText('connecting');
  await page.evaluate(() => window.demoSockets[1].deliver({ jobId: 'job-a', sequence: 2, event: 'job.progress', progress: 80, message: 'stale event' }));
  await page.evaluate(() => window.demoSockets[1].onerror());
  await expect(page.locator('#events li')).toHaveCount(0);
  await expect(page.locator('#progress')).toHaveJSProperty('value', 0);
  await expect(page.locator('#status')).toHaveText('connecting');
  await page.evaluate(() => window.demoSockets[2].onopen());
  await expect(page.locator('#status')).toHaveText('connected');
});
