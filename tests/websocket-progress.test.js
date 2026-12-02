'use strict';

const { test, expect } = require('@playwright/test');
const http = require('http');
const WebSocket = require('ws');
const { JobManager } = require('../src/jobManager');
const { JobEvents } = require('../src/jobEvents');
const { attachWebSocket } = require('../src/server');

test.describe('job progress WebSocket', () => {
  let manager;
  let events;
  let server;
  let base;
  let job;
  let ticket;
  const apiToken = 'websocket-test-token';

  test.beforeEach(async () => {
    manager = new JobManager({ filePath: require('path').join(require('os').tmpdir(), `allconnect-ws-${Date.now()}-${Math.random()}.json`) });
    events = new JobEvents();
    job = manager.enqueue(async () => ({ status: 'completed' }), { source: 'test' });
    ticket = events.issueTicket(job.job.id);
    events.emit(job.job.id, { event: 'job.queued', status: 'queued', message: 'Automation job accepted and queued.' });
    server = http.createServer((req, res) => res.end('ok'));
    attachWebSocket(server, manager, events, apiToken);
    server.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `ws://127.0.0.1:${server.address().port}/ws?jobId=${job.job.id}&ticket=${ticket}`;
  });

  test.afterEach(async () => {
    manager.cancelQueued();
    await manager.waitForIdle();
    if (server) await new Promise(resolve => server.close(resolve));
  });

  test('requires a valid job-scoped ticket and existing job', async () => {
    const missing = new WebSocket(base.replace(`&ticket=${ticket}`, ''));
    const missingResponse = await new Promise(resolve => missing.once('unexpected-response', (_request, response) => resolve(response)));
    expect(missingResponse.statusCode).toBe(401);
    const wrong = new WebSocket(base.replace(ticket, 'wrong-ticket'));
    const wrongResponse = await new Promise(resolve => wrong.once('unexpected-response', (_request, response) => resolve(response)));
    expect(wrongResponse.statusCode).toBe(401);
    const invalidAuth = new WebSocket(base, { headers: { Authorization: 'Bearer invalid' } });
    const invalidAuthResponse = await new Promise(resolve => invalidAuth.once('unexpected-response', (_request, response) => resolve(response)));
    expect(invalidAuthResponse.statusCode).toBe(401);
    const unknown = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?jobId=unknown&ticket=${ticket}`);
    const unknownResponse = await new Promise(resolve => unknown.once('unexpected-response', (_request, response) => resolve(response)));
    expect(unknownResponse.statusCode).toBe(401);
  });

  test('replays history then streams ordered live events and keeps jobs isolated', async () => {
    const client = new WebSocket(base, { headers: { Authorization: `Bearer ${apiToken}` } });
    const received = [];
    client.on('message', data => received.push(JSON.parse(data.toString())));
    await new Promise(resolve => client.once('open', resolve));
    events.progress(job.job.id, 'Portal Login');
    events.progress(job.job.id, 'Portal Login');
    events.activity(job.job.id, {
      stage: 'basic_information', activityId: 'customer_name_filled',
      activityStatus: 'completed', message: 'Customer name filled.'
    });
    events.emit('another-job', { event: 'job.progress', status: 'running', message: 'safe' });
    await expect.poll(() => received.length).toBe(3);
    expect(received.map(event => event.sequence)).toEqual([1, 2, 3]);
    expect(received[1]).toMatchObject({ event: 'job.progress', step: 1, totalSteps: 10, progress: 10 });
    expect(received[2]).toMatchObject({ event: 'job.activity', progress: 10, completedSteps: 1 });
    expect(JSON.stringify(received)).not.toMatch(/ssn|dob|cardNumber|cvv|jwe/i);
    client.close();
  });

  test('records activity without advancing milestone progress and excludes unapproved fields', () => {
    events.progress(job.job.id, 'Portal Login');
    const activity = events.activity(job.job.id, {
      stage: 'basic_information', activityId: 'customer_name_filled',
      activityStatus: 'completed', message: 'Customer name filled',
      ssn: '123456789', sensitiveData: { dob: '01/02/1990' }
    });
    expect(activity).toMatchObject({
      event: 'job.activity', sequence: 3, stage: 'basic_information',
      activityId: 'customer_name_filled', activityStatus: 'completed',
      completedSteps: 1, totalSteps: 10, progress: 10
    });
    expect(activity).not.toHaveProperty('ssn');
    expect(activity).not.toHaveProperty('sensitiveData');
    expect(events.activity(job.job.id, { ...activity, stage: 'unsafe', activityId: 'raw' })).toBeNull();
    expect(events.replay(job.job.id).filter(event => event.event === 'job.progress')).toHaveLength(1);
  });

  test('replays terminal events and closes the subscription', async () => {
    events.emit(job.job.id, { event: 'job.completed', status: 'completed', step: 1, totalSteps: 10, progress: 100, stage: 'order_summary', message: 'Automation completed successfully', finalOrderSubmitted: false });
    const client = new WebSocket(base);
    const received = [];
    client.on('message', data => received.push(JSON.parse(data.toString())));
    await new Promise(resolve => client.once('close', resolve));
    expect(received.map(event => event.event)).toEqual(['job.queued', 'job.completed']);
    expect(received[1].finalOrderSubmitted).toBe(false);
  });

  test('reconnect replays events generated while disconnected', async () => {
    events.progress(job.job.id, 'Portal Login');
    events.progress(job.job.id, 'Address Validation');
    const client = new WebSocket(base);
    const received = [];
    client.on('message', data => received.push(JSON.parse(data.toString())));
    await new Promise(resolve => client.once('open', resolve));
    await expect.poll(() => received.length).toBe(3);
    expect(received.map(event => event.sequence)).toEqual([1, 2, 3]);
    expect(received[2].progress).toBe(20);
    client.close();
  });

  test('queued cancellation is replayable as a terminal event', async () => {
    events.emit(job.job.id, { event: 'job.cancelled', status: 'cancelled', message: 'Queued automation job was cancelled.' });
    const client = new WebSocket(base);
    const received = [];
    client.on('message', data => received.push(JSON.parse(data.toString())));
    await new Promise(resolve => client.once('close', resolve));
    expect(received.at(-1).event).toBe('job.cancelled');
  });
});
