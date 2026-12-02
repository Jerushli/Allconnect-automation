'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { test, expect } = require('@playwright/test');
const { createApp, attachWebSocket } = require('../src/server');
const { encryptJwe, getKeyId } = require('../src/encryption');
const { makeSensitivePayload } = require('../src/sensitiveInput');

const screenshotDirectory = path.join(process.cwd(), 'screenshots');
fs.mkdirSync(screenshotDirectory, { recursive: true });

async function captureMonitoringState(page, state) {
  await page.screenshot({ path: path.join(screenshotDirectory, `monitor-${state}.png`), fullPage: true });
}

const token = 'server-only-demo-adapter-token';
const scenario = require('../test-data/scenarios/scenario-01-new-customer.json');
const keys = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const keySet = { ...keys, kid: getKeyId(keys.publicKey) };

test.describe('unified demo adapter', () => {
  let directory;
  let app;
  let server;
  let baseUrl;
  let captured;

  test.beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'allconnect-demo-adapter-'));
    app = createApp({
      apiToken: token,
      jweKeys: keySet,
      jobStorePath: path.join(directory, 'jobs.json'),
      runAutomation: async (input, options) => {
        captured = {
          ...(input.sensitiveData.identity ? { identity: { ...input.sensitiveData.identity } } : {}),
          ...(input.sensitiveData.payment ? { payment: { ...input.sensitiveData.payment } } : {}),
          progressCallbackAvailable: typeof options?.onProgress === 'function'
        };
        if (options?.onProgress) {
          for (const step of ['Portal Login', 'Basic Information', 'Address Validation', 'Customer Qualification', 'Recommendations', 'Plan Selection', 'Checkout Inspection', 'Apply Customizations', 'Account Holder Forward', 'Demo Credit Check, Installation and Payment']) options.onProgress(step);
        }
        return { status: 'completed', summary: { workflowCompleted: true }, safetyCheckpoint: {} };
      }
    });
    server = http.createServer(app);
    attachWebSocket(server, app.locals.jobManager, app.locals.jobEvents, token);
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterAll(async () => {
    await app.locals.jobManager.waitForIdle();
    if (server) await new Promise(resolve => server.close(resolve));
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  test('serves the unified page and only allowlisted scenario files without API credentials', async () => {
    const page = await fetch(`${baseUrl}/demo`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Start Automation');
    expect(html).not.toContain(token);
    expect(html).not.toContain('API_TOKEN');

    const scenarioResponse = await fetch(`${baseUrl}/demo/scenarios/scenario-07-concert-test.json`);
    expect(scenarioResponse.status).toBe(200);
    expect((await scenarioResponse.json()).provider).toBe('ProviderXX');
    const traversal = await fetch(`${baseUrl}/demo/scenarios/..%2F..%2F.env`);
    expect(traversal.status).toBe(404);
  });

  test('rejects cross-origin initiation and forwards same-origin JWE through the existing jobs API', async () => {
    const rejected = await fetch(`${baseUrl}/demo-api/jobs`, {
      method: 'POST',
      headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: scenario, sensitiveJwe: 'opaque' })
    });
    expect(rejected.status).toBe(403);

    const payload = makeSensitivePayload(scenario, {
      identity: { ssn: '123456789', dob: '01/02/1990' }
    });
    const sensitiveJwe = encryptJwe(payload, keySet.publicKey, keySet.kid);
    const acceptedResponse = await fetch(`${baseUrl}/demo-api/jobs`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: scenario, sensitiveJwe })
    });
    const accepted = await acceptedResponse.json();
    expect(acceptedResponse.status).toBe(202);
    expect(accepted.jobId).toBeTruthy();
    expect(accepted.subscriptionTicket).toBeTruthy();
    expect(JSON.stringify(accepted)).not.toContain(token);
    await app.locals.jobManager.waitForIdle();
    expect(captured).toMatchObject({
      identity: { ssn: '123456789', dob: '01/02/1990' },
      progressCallbackAvailable: true
    });
  });

  test('browser encrypts identity and automatically starts, monitors, and deduplicates a job', async ({ page }) => {
    await page.goto(`${baseUrl}/demo`);
    await expect(page.locator('#scenario option')).toHaveCount(7);
    await expect(page.locator('#ssn')).toHaveAttribute('type', 'password');
    await page.locator('#ssn').fill('123456789');
    await page.locator('#dob').fill('01/02/1990');

    let releaseAdapter;
    let adapterEntered;
    const enteredAdapter = new Promise(resolve => { adapterEntered = resolve; });
    let requests = 0;
    await page.route('**/demo-api/jobs', async route => {
      requests += 1;
      adapterEntered();
      await new Promise(resolve => { releaseAdapter = resolve; });
      await route.continue();
    });
    const start = page.locator('#start');
    await start.click();
    await enteredAdapter;
    await expect(start).toBeDisabled();
    await start.evaluate(button => button.click());
    expect(requests).toBe(1);
    releaseAdapter();

    await expect(page.locator('#result')).toContainText('Completed; final order not submitted');
    await expect(page.locator('#percentage')).toHaveText('100%');
    await expect(page.locator('#events li')).toHaveCount(12);
    await expect(page.locator('#connection')).toHaveText('closed');
    await expect(page.locator('#completionDetails')).toBeVisible();
    await expect(page.locator('#orderSummaryResult')).toHaveText('Reached and verified');
    await expect(page.locator('#submissionResult')).toHaveText('Not submitted');
    await expect(page.locator('#monitor')).toHaveAttribute('data-state', 'completed');
    await captureMonitoringState(page, 'completed');
    expect(captured.identity).toEqual({ ssn: '123456789', dob: '01/02/1990' });
    expect(JSON.stringify(captured)).not.toContain(token);
    expect(await page.locator('#ssn').inputValue()).toBe('');
    expect(await page.locator('#dob').inputValue()).toBe('');
    expect(await page.locator('#events').innerText()).not.toMatch(/123456789|01\/02\/1990|subscriptionTicket|server-only-demo-adapter-token/i);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  });

  test('loads runtime card fields only for an EZ-Enroll scenario and uses the existing encrypted payment format', async ({ page }) => {
    await page.goto(`${baseUrl}/demo`);
    await page.locator('#scenario').selectOption('scenario-04-ez-enroll.json');
    await expect(page.locator('#cardNumber')).toHaveAttribute('type', 'password');
    await expect(page.locator('#ssn')).toHaveCount(0);
    await page.locator('#cardHolderName').fill('Demo Test');
    await page.locator('#cardNumber').fill('4111111111111111');
    await page.locator('#expirationMonth').fill('12');
    await page.locator('#expirationYear').fill('2030');
    await page.locator('#cvv').fill('123');
    await page.locator('#start').click();

    await expect(page.locator('#result')).toContainText('Completed; final order not submitted');
    expect(captured.payment).toMatchObject({
      cardType: 'Visa', cardHolderName: 'Demo Test', cardNumber: '4111111111111111',
      expirationMonth: '12', expirationYear: '2030', cvv: '123'
    });
    expect(await page.locator('#cardNumber').inputValue()).toBe('');
    expect(await page.locator('#cvv').inputValue()).toBe('');
  });

  test('does not connect a socket when initiation fails and permits a new request after terminal completion', async ({ page }) => {
    await page.goto(`${baseUrl}/demo`);
    await page.locator('#ssn').fill('123456789');
    await page.locator('#dob').fill('01/02/1990');
    let failInitiation = true;
    let initiationRequests = 0;
    await page.route('**/demo-api/jobs', async route => {
      initiationRequests += 1;
      if (failInitiation) {
        failInitiation = false;
        await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ message: 'Scenario validation failed safely.' }) });
      } else await route.continue();
    });
    await page.locator('#start').click();
    await expect(page.locator('#result')).toHaveText('Not started');
    await expect(page.locator('#connection')).toHaveText('disconnected');
    await page.locator('#ssn').fill('123456789');
    await page.locator('#dob').fill('01/02/1990');
    await page.locator('#start').click();
    await expect(page.locator('#result')).toContainText('Completed; final order not submitted');
    expect(initiationRequests).toBe(2);
    await expect(page.locator('#events li')).toHaveCount(12);
  });

  test('groups replayed activities and displays sanitized terminal failure details without changing completed progress', async ({ page }) => {
    const reason = "This customer has a past-due balance of $245.67 with ProviderXX. The order can't continue until the balance is paid.";
    await page.goto(`${baseUrl}/demo`);
    await page.evaluate(() => {
      window.demoSockets = [];
      window.WebSocket = class {
        constructor(url) { this.url = url; window.demoSockets.push(this); }
        close() {}
        deliver(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
      };
    });
    await page.route('**/demo-api/jobs', route => route.fulfill({
      status: 202, contentType: 'application/json',
      body: JSON.stringify({ jobId: 'c2-job', subscriptionTicket: 'c2-ticket', status: 'queued' })
    }));
    await page.locator('#ssn').fill('123456789');
    await page.locator('#dob').fill('01/02/1990');
    await page.locator('#start').click();
    await expect.poll(() => page.evaluate(() => window.demoSockets.length)).toBe(1);
    await page.evaluate(({ reason }) => {
      const socket = window.demoSockets[0];
      socket.onopen();
      socket.deliver({ jobId: 'c2-job', sequence: 1, event: 'job.queued', status: 'queued', message: 'Queued' });
      const stages = ['portal_login', 'basic_information', 'address_validation', 'customer_qualification', 'recommendations', 'plan_selection', 'checkout', 'product_customization'];
      stages.forEach((stage, index) => socket.deliver({
        jobId: 'c2-job', sequence: index + 2, event: 'job.progress', stage,
        status: 'running', step: index + 1, totalSteps: 10, progress: (index + 1) * 10,
        message: `Milestone ${index + 1} completed`
      }));
      socket.deliver({
        jobId: 'c2-job', sequence: 10, event: 'job.activity', stage: 'account_holder_qualification',
        activityId: 'account_holder_forward_started', activityStatus: 'started', completedSteps: 8,
        totalSteps: 10, progress: 80, message: 'Submitting account holder qualification.'
      });
      socket.deliver({
        jobId: 'c2-job', sequence: 11, event: 'job.activity', stage: 'account_holder_qualification',
        activityId: 'account_holder_forward_started', activityStatus: 'failed', completedSteps: 8,
        totalSteps: 10, progress: 80, message: 'Account Holder Forward did not complete.'
      });
      socket.deliver({
        jobId: 'c2-job', sequence: 12, event: 'job.failed', status: 'failed', step: 8,
        totalSteps: 10, progress: 80, stage: 'account_holder_qualification',
        failedStage: 'account_holder_qualification', failedStep: 'Account Holder Forward',
        failureCategory: 'credit_check', failureCode: 'CREDIT_CHECK_FAILED',
        lastCompletedStage: 'product_customization',
        message: `${reason} <img src=x onerror=alert(1)>`
      });
      socket.onclose();
    }, { reason });

    await expect(page.locator('#result')).toHaveText('Failed');
    await expect(page.locator('#progress')).toHaveJSProperty('value', 80);
    await expect(page.locator('#steps')).toHaveText('8 / 10');
    await expect(page.locator('#failureDetails')).toBeVisible();
    await expect(page.locator('#monitor')).toHaveAttribute('data-state', 'failed');
    await expect(page.locator('#failedStage')).toHaveText('Account holder qualification');
    await expect(page.locator('#failedStep')).toHaveText('Account Holder Forward');
    await expect(page.locator('#failureCategory')).toHaveText('credit_check');
    await expect(page.locator('#failureCode')).toHaveText('CREDIT_CHECK_FAILED');
    await expect(page.locator('#lastCompletedStage')).toHaveText('Product customization');
    await expect(page.locator('#failureReason')).toContainText(reason);
    await expect(page.locator('#failureReason img')).toHaveCount(0);
    await expect(page.locator('#events img')).toHaveCount(0);
    await expect(page.locator('#milestones details').nth(7).locator('summary')).toContainText('Completed');
    await expect(page.locator('#milestones details').nth(8).locator('summary')).toContainText('Failed');
    await expect(page.locator('#milestones details').nth(8).locator('summary')).toHaveAttribute('data-status', 'failed');
    await expect(page.locator('#milestones details').nth(8)).toHaveAttribute('open', '');
    await expect(page.locator('#milestones details').nth(8).locator('li')).toHaveCount(2);
    await expect(page.locator('#milestones details').nth(9).locator('summary')).toContainText('Pending');
    await expect(page.locator('#connection')).toHaveText('closed');
    await captureMonitoringState(page, 'failed');
  });

  test('renders the numbered timeline, respects manual collapse, and shows activity status without advancing progress', async ({ page }) => {
    await page.goto(`${baseUrl}/demo`);
    await page.evaluate(() => {
      window.demoSockets = [];
      window.WebSocket = class {
        constructor(url) { this.url = url; window.demoSockets.push(this); }
        close() {}
        deliver(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
      };
    });
    await page.route('**/demo-api/jobs', route => route.fulfill({
      status: 202, contentType: 'application/json',
      body: JSON.stringify({ jobId: 'timeline-job', subscriptionTicket: 'timeline-ticket', status: 'queued' })
    }));

    await expect(page.locator('#progress')).toHaveJSProperty('value', 0);
    await expect(page.locator('#milestones details')).toHaveCount(10);
    await expect(page.locator('#milestones details').first().locator('summary')).toContainText('1. Portal Login');
    await expect(page.locator('#milestones details').first()).not.toHaveAttribute('open', '');
    await expect(page.locator('.history')).not.toHaveAttribute('open', '');
    await captureMonitoringState(page, 'ready');

    await page.locator('#ssn').fill('123456789');
    await page.locator('#dob').fill('01/02/1990');
    await page.locator('#start').click();
    await expect.poll(() => page.evaluate(() => window.demoSockets.length)).toBe(1);
    await page.evaluate(() => {
      const socket = window.demoSockets[0];
      socket.onopen();
      socket.deliver({ jobId: 'timeline-job', sequence: 1, event: 'job.activity', stage: 'plan_selection', activityStatus: 'started', message: 'Searching for requested plan.' });
    });
    const planMilestone = page.locator('#milestones details').nth(5);
    await expect(planMilestone).toHaveAttribute('open', '');
    await expect(planMilestone.locator('summary')).toHaveAttribute('data-status', 'in_progress');
    await expect(page.locator('#progress')).toHaveJSProperty('value', 0);
    await expect(planMilestone.locator('.activity-started')).toContainText('Searching for requested plan.');
    await captureMonitoringState(page, 'running');

    await planMilestone.locator('summary').click();
    await expect(planMilestone).not.toHaveAttribute('open', '');
    await page.evaluate(() => window.demoSockets[0].deliver({
      jobId: 'timeline-job', sequence: 2, event: 'job.activity', stage: 'plan_selection',
      activityStatus: 'completed', message: 'Requested plan details verified.'
    }));
    await expect(planMilestone).not.toHaveAttribute('open', '');
    await expect(planMilestone.locator('.activity-completed')).toContainText('Requested plan details verified.');
    await expect(page.locator('#progress')).toHaveJSProperty('value', 0);
  });

  test('reconnects with the same job, respects manual disconnect, and ignores stale terminal sockets', async ({ page }) => {
    await page.goto(`${baseUrl}/demo`);
    await page.evaluate(() => {
      window.demoSockets = [];
      window.WebSocket = class {
        constructor(url) { this.url = url; window.demoSockets.push(this); }
        close() { this.closeRequested = true; }
        deliver(event) { this.onmessage?.({ data: JSON.stringify(event) }); }
      };
    });
    let initiationCount = 0;
    await page.route('**/demo-api/jobs', route => {
      initiationCount += 1;
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({
        jobId: `ui-job-${initiationCount}`, subscriptionTicket: `ui-ticket-${initiationCount}`, status: 'queued'
      }) });
    });
    const fillIdentity = async () => {
      await page.locator('#ssn').fill('123456789');
      await page.locator('#dob').fill('01/02/1990');
      await page.locator('#start').click();
    };
    await fillIdentity();
    await expect.poll(() => page.evaluate(() => window.demoSockets.length)).toBe(1);
    await page.evaluate(() => {
      const socket = window.demoSockets[0];
      socket.onopen();
      socket.deliver({ jobId: 'ui-job-1', sequence: 1, event: 'job.queued', status: 'queued', message: 'Queued' });
      socket.deliver({ jobId: 'ui-job-1', sequence: 2, event: 'job.progress', step: 1, totalSteps: 10, progress: 10, stage: 'portal_login', message: 'Portal login completed' });
      socket.onclose();
    });
    await expect.poll(() => page.evaluate(() => window.demoSockets.length)).toBe(2);
    await expect(page.locator('#connection')).toHaveText('connecting');
    const socketUrls = await page.evaluate(() => window.demoSockets.map(socket => socket.url));
    expect(new URL(socketUrls[0]).searchParams.get('jobId')).toBe('ui-job-1');
    expect(new URL(socketUrls[1]).searchParams.get('jobId')).toBe('ui-job-1');
    expect(new URL(socketUrls[0]).searchParams.get('ticket')).toBe('ui-ticket-1');
    await page.evaluate(() => {
      const socket = window.demoSockets[1];
      socket.onopen();
      socket.deliver({ jobId: 'ui-job-1', sequence: 1, event: 'job.queued', status: 'queued', message: 'Queued' });
      socket.deliver({ jobId: 'ui-job-1', sequence: 2, event: 'job.progress', step: 1, totalSteps: 10, progress: 10, stage: 'portal_login', message: 'Portal login completed' });
      socket.deliver({ jobId: 'ui-job-1', sequence: 3, event: 'job.progress', step: 2, totalSteps: 10, progress: 20, stage: 'basic_information', message: 'Basic information completed' });
    });
    await expect(page.locator('#events li')).toHaveCount(3);
    await page.locator('#disconnect').click();
    await page.evaluate(() => window.demoSockets[1].onclose());
    await expect(page.locator('#connection')).toHaveText('disconnected');
    await expect(page.locator('#reconnect')).toBeVisible();
    await page.waitForTimeout(1100);
    expect(await page.evaluate(() => window.demoSockets.length)).toBe(2);

    await page.locator('#reconnect').click();
    await expect.poll(() => page.evaluate(() => window.demoSockets.length)).toBe(3);
    await page.evaluate(() => {
      const socket = window.demoSockets[2];
      socket.onopen();
      socket.deliver({ jobId: 'ui-job-1', sequence: 1, event: 'job.queued', status: 'queued', message: 'Queued' });
      socket.deliver({ jobId: 'ui-job-1', sequence: 2, event: 'job.progress', step: 1, totalSteps: 10, progress: 10, stage: 'portal_login', message: 'Portal login completed' });
      socket.deliver({ jobId: 'ui-job-1', sequence: 3, event: 'job.progress', step: 2, totalSteps: 10, progress: 20, stage: 'basic_information', message: 'Basic information completed' });
      socket.deliver({ jobId: 'ui-job-1', sequence: 4, event: 'job.completed', status: 'completed', step: 10, totalSteps: 10, progress: 100, stage: 'order_summary', message: 'Automation completed successfully', finalOrderSubmitted: false });
      socket.onclose();
    });
    await expect(page.locator('#events li')).toHaveCount(4);
    await expect(page.locator('#result')).toHaveText('Completed; final order not submitted');
    await expect(page.locator('#stage')).toHaveText('Order Summary');
    await expect(page.locator('#connection')).toHaveText('closed');
    await expect(page.locator('#completionDetails')).toBeVisible();
    await expect(page.locator('#orderSummaryResult')).toHaveText('Reached and verified');
    await expect(page.locator('#submissionResult')).toHaveText('Not submitted');
    await expect(page.locator('#monitor')).toHaveAttribute('data-state', 'completed');
    await expect(page.locator('#milestones details').nth(9).locator('summary')).toHaveAttribute('data-status', 'completed');
    await page.waitForTimeout(1100);
    expect(await page.evaluate(() => window.demoSockets.length)).toBe(3);

    await page.locator('#ssn').fill('123456789');
    await page.locator('#dob').fill('01/02/1990');
    await page.locator('#start').click();
    await expect.poll(() => page.evaluate(() => window.demoSockets.length)).toBe(4);
    await page.evaluate(() => {
      window.demoSockets[2].onclose();
      window.demoSockets[2].deliver({ jobId: 'ui-job-1', sequence: 5, event: 'job.progress', progress: 90, message: 'stale' });
    });
    await expect(page.locator('#connection')).toHaveText('connecting');
    await expect(page.locator('#events li')).toHaveCount(0);
    await page.evaluate(() => {
      const socket = window.demoSockets[3];
      socket.onopen();
      socket.deliver({ jobId: 'ui-job-2', sequence: 1, event: 'job.queued', status: 'queued', message: 'Queued' });
    });
    await expect(page.locator('#events li')).toHaveCount(1);
    expect(initiationCount).toBe(2);
  });
});
