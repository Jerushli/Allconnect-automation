'use strict';

const crypto = require('crypto');
const http = require('http');
const { test, expect } = require('@playwright/test');
const WebSocket = require('ws');
const sampleOrder = require('../test-data/sample-order.json');
const { createApp } = require('../src/server');
const { encryptJwe, getKeyId } = require('../src/encryption');
const { SENSITIVE_TTL_MS } = require('../src/sensitiveInput');
const { attachWebSocket } = require('../src/server');

let server;
let baseUrl;
let capturedInput;
let testApp;
let failAsyncAutomation = false;
let emitAsyncActivity = false;
let asyncFailureProgress = 9;
let asyncFailureContext = null;
const token = 'jwe-test-api-token';
const pair = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const keys = { ...pair, kid: getKeyId(pair.publicKey) };

function identityPayload(now = Date.now()) {
  return {
    version: 1,
    issuedAt: now,
    expiresAt: now + SENSITIVE_TTL_MS,
    scenario: 'credit-check-identity',
    identity: { ssn: '123456789', dob: '01/02/1990' }
  };
}

async function postScenario(payload) {
  const jwe = encryptJwe(payload, keys.publicKey, keys.kid);
  return fetch(`${baseUrl}/api/scenarios/run`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ order: sampleOrder, sensitiveJwe: jwe })
  });
}

async function postJob(payload, order = sampleOrder) {
  const jwe = encryptJwe(payload, keys.publicKey, keys.kid);
  return fetch(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ order, sensitiveJwe: jwe })
  });
}

test.describe('JWE scenario API', () => {
  test.beforeAll(async () => {
    testApp = createApp({
      apiToken: token,
      jweKeys: keys,
      runAutomation: async (input, options) => {
        // The API deliberately zeroes decrypted secrets after the runner returns.
        // Snapshot only inside the runner so this test verifies delivery without
        // requiring sensitive values to remain in memory after completion.
        capturedInput = {
          sensitiveData: {
            identity: input.sensitiveData?.identity
              ? { ...input.sensitiveData.identity }
              : undefined,
            payment: input.sensitiveData?.payment
              ? { ...input.sensitiveData.payment }
              : undefined
          }
        };
        if (emitAsyncActivity && options?.onActivity) {
          emitAsyncActivity = false;
          options.onActivity({
            stage: 'basic_information', activityId: 'customer_name_filled',
            activityStatus: 'completed', message: 'Customer name filled.', ssn: '123456789'
          });
        }
        if (options?.onProgress) {
          const steps = ['Portal Login', 'Basic Information', 'Address Validation', 'Customer Qualification', 'Recommendations', 'Plan Selection', 'Checkout Inspection', 'Apply Customizations', 'Account Holder Forward', 'Demo Credit Check, Installation and Payment'];
          for (const step of steps.slice(0, failAsyncAutomation ? asyncFailureProgress : 10)) options.onProgress(step);
        }
        if (failAsyncAutomation && options?.onProgress) {
          failAsyncAutomation = false;
          const failure = new Error('simulator failure');
          failure.failureStep = asyncFailureContext?.step || 'Demo Credit Check, Installation and Payment';
          if (asyncFailureContext) Object.assign(failure, {
            failureType: asyncFailureContext.category,
            failureMessage: asyncFailureContext.message,
            portalMessages: [asyncFailureContext.message]
          });
          asyncFailureContext = null;
          asyncFailureProgress = 9;
          throw failure;
        }
        return { status: 'completed', summary: {}, steps: [], safetyCheckpoint: {} };
      }
    });
    server = http.createServer(testApp);
    attachWebSocket(server, testApp.locals.jobManager, testApp.locals.jobEvents);
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
  });

  test('publishes only the server public key and matching key ID', async () => {
    const response = await fetch(`${baseUrl}/api/crypto/public-key`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.publicKey).toContain('PUBLIC KEY');
    expect(body.kid).toBe(keys.kid);
    expect(body).not.toHaveProperty('privateKey');
  });

  test('decrypts JWE on the backend and passes sensitive values to the runner', async () => {
    const response = await postScenario(identityPayload());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.status).toBe('completed');
    expect(capturedInput.sensitiveData.identity).toEqual({ ssn: '123456789', dob: '01/02/1990' });
  });


  test('accepts an encrypted asynchronous job and exposes sanitized persistent status', async () => {
    const response = await postJob(identityPayload());
    const accepted = await response.json();
    expect(response.status).toBe(202);
    expect(accepted.status).toBe('queued');
    expect(accepted.jobId).toBeTruthy();
    expect(typeof accepted.subscriptionTicket).toBe('string');
    expect(accepted.subscriptionTicket).toHaveLength(43);

    let job;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const statusResponse = await fetch(`${baseUrl}/api/jobs/${accepted.jobId}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(statusResponse.status).toBe(200);
      job = (await statusResponse.json()).job;
      if (job.status === 'completed' || job.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    expect(job.status).toBe('completed');
    expect(job.outcome).toBe('completed');
    const events = testApp.locals.jobEvents.replay(accepted.jobId);
    const progress = events.filter(event => event.event === 'job.progress');
    expect(progress).toHaveLength(10);
    expect(progress.map(event => event.progress)).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(progress.map(event => event.sequence)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(events.at(-1)).toMatchObject({ event: 'job.completed', finalOrderSubmitted: false });
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?jobId=${accepted.jobId}&ticket=${accepted.subscriptionTicket}`);
    const replayed = [];
    socket.on('message', message => replayed.push(JSON.parse(message.toString())));
    await new Promise(resolve => socket.once('close', resolve));
    expect(replayed.map(event => event.sequence)).toEqual(events.map(event => event.sequence));
    expect(replayed.at(-1).event).toBe('job.completed');
    expect(JSON.stringify(job)).not.toContain('123456789');
    expect(capturedInput.sensitiveData.identity).toEqual({ ssn: '123456789', dob: '01/02/1990' });
  });

  test('reports a sanitized failed stage and retains only completed progress', async () => {
    failAsyncAutomation = true;
    const response = await postJob(identityPayload());
    const accepted = await response.json();
    expect(response.status).toBe(202);
    let job;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      job = testApp.locals.jobManager.get(accepted.jobId);
      if (job?.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(job.status).toBe('failed');
    const events = testApp.locals.jobEvents.replay(accepted.jobId);
    expect(events.at(-1)).toMatchObject({ event: 'job.failed', stage: 'installation_payment', failureCode: 'SIMULATOR_FAILED', progress: 90 });
    expect(JSON.stringify(events)).not.toContain('simulator failure');
  });

  test('streams safe activity without advancing milestone progress', async () => {
    emitAsyncActivity = true;
    const response = await postJob(identityPayload());
    const accepted = await response.json();
    expect(response.status).toBe(202);
    await expect.poll(() => testApp.locals.jobManager.get(accepted.jobId)?.status).toBe('completed');
    const events = testApp.locals.jobEvents.replay(accepted.jobId);
    const activity = events.find(event => event.event === 'job.activity');
    expect(activity).toMatchObject({
      stage: 'basic_information', activityId: 'customer_name_filled',
      activityStatus: 'completed', completedSteps: 0, totalSteps: 10, progress: 0
    });
    expect(activity).not.toHaveProperty('ssn');
    expect(events.filter(event => event.event === 'job.progress')).toHaveLength(10);
    expect(events.map(event => event.sequence)).toEqual(events.map((_, index) => index + 1));
  });

  test('forwards the captured sanitized failure detail and preserves the last completed milestone', async () => {
    const reason = "This customer has a past-due balance of $245.67 with ProviderXX. The order can't continue until the balance is paid.";
    failAsyncAutomation = true;
    asyncFailureProgress = 8;
    asyncFailureContext = { category: 'credit_check', step: 'Account Holder Forward', message: reason };
    const response = await postJob(identityPayload(), {
      ...sampleOrder,
      customer: { ...sampleOrder.customer, lastName: 'Pastdue' }
    });
    const accepted = await response.json();
    expect(response.status).toBe(202);
    await expect.poll(() => testApp.locals.jobManager.get(accepted.jobId)?.status).toBe('failed');
    const events = testApp.locals.jobEvents.replay(accepted.jobId);
    expect(events.at(-1)).toMatchObject({
      event: 'job.failed', stage: 'account_holder_qualification',
      failedStage: 'account_holder_qualification', failedStep: 'Account Holder Forward',
      failureCategory: 'credit_check', failureCode: 'CREDIT_CHECK_FAILED',
      step: 8, progress: 80, lastCompletedStage: 'product_customization', message: reason
    });
    expect(JSON.stringify(events)).not.toMatch(/123456789|01\/02\/1990|jwe-test-api-token|subscriptionTicket/i);
  });

  test('rejects invalid decrypted identity with a safe failure code and writes a report', async () => {
    const invalid = identityPayload();
    invalid.identity.dob = '02/31/1990';
    const response = await postScenario(invalid);
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.failureStage).toBe('input_validation');
    expect(body.failureType).toBe('input_validation');
    expect(body.failureCode).toBe('DOB_DATE_INVALID');
    expect(body.reportSaved).toBe(true);
    expect(JSON.stringify(body)).not.toContain('123456789');
  });

  test('rejects expired JWE payloads before starting automation', async () => {
    const expired = identityPayload(Date.now() - SENSITIVE_TTL_MS - 1);
    expired.expiresAt = expired.issuedAt + SENSITIVE_TTL_MS;
    const previous = capturedInput;
    const response = await postScenario(expired);
    const body = await response.json();
    expect(response.status).toBe(428);
    expect(body.status).toBe('sensitive_input_expired');
    expect(capturedInput).toBe(previous);
  });
});
