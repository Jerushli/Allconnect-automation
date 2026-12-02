
require('dotenv').config();

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const {
  runAutomation: defaultRunAutomation,
  validateInput
} = require('./main');

const { mapOrderToAutomationInput } = require('./orderMapper');
const { classifyError, isSafeWorkflowStep } = require('./recovery');
const { sanitizePortalMessages } = require('./diagnostics');
const { decryptJwe } = require('./encryption');
const { ensureServerKeyPair } = require('./keyManagement');
const { validateSensitivePayload, zeroSensitivePayload } = require('./sensitiveInput');
const { JobManager } = require('./jobManager');
const { JobEvents } = require('./jobEvents');

function safeFailureCode(error) {
  if (/^(SSN_|DOB_|CVV_|EXPIRY_|TEST_CARD_|SENSITIVE_|IDENTITY_PAYLOAD_|PAYMENT_PAYLOAD_)[A-Z0-9_]*$/.test(String(error?.code || ''))) {
    return error.code;
  }
  const known = new Map([
    ['Sensitive JWE payload is invalid.', 'SENSITIVE_PAYLOAD_INVALID'],
    ['Sensitive input validity must be exactly seven minutes.', 'SENSITIVE_TTL_INVALID'],
    ['Encrypted identity payload is incomplete.', 'IDENTITY_PAYLOAD_INCOMPLETE'],
    ['Encrypted payment payload is incomplete.', 'PAYMENT_PAYLOAD_INCOMPLETE'],
    ['DOB must use MM/DD/YYYY format.', 'DOB_FORMAT_INVALID'],
    ['DOB is not a valid calendar date.', 'DOB_DATE_INVALID'],
    ['Only supported synthetic test-card numbers are accepted.', 'TEST_CARD_UNSUPPORTED'],
    ['Simulator test-card expiry must be in the future.', 'TEST_CARD_EXPIRED']
  ]);
  if (error?.code === 'SENSITIVE_INPUT_EXPIRED') return 'SENSITIVE_INPUT_EXPIRED';
  if (error?.code === 'AUTOMATION_TIMEOUT') return 'AUTOMATION_TIMEOUT';
  if (error?.code === 'FORM_FIELD_ACTION_FAILED') return 'FIELD_VALIDATION_FAILED';
  return known.get(String(error?.message || '')) || 'SCENARIO_VALIDATION_FAILED';
}

function saveApiFailureReport({ runId, stage, type, code }) {
  const directory = path.resolve(__dirname, '..', 'reports');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeRunId = /^[a-f0-9-]{36}$/i.test(runId || '') ? runId : crypto.randomUUID();
  const report = {
    runId: safeRunId,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: 'failed',
    failure: { stage, type, code },
    durationMs: 0,
    summary: { status: 'failed', failedStep: stage, orderSummaryReached: false, placeOrderClicked: false, finalOrderSubmitted: false },
    safetyCheckpoint: { creditCheckPerformed: false, paymentPerformed: false, installationConfirmed: false, finalOrderSubmitted: false }
  };
  const filePath = path.join(directory, `execution-report-${timestamp}-${safeRunId.slice(0, 8)}.json`);
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(temporaryPath); } catch { /* temporary file may not exist */ }
    throw error;
  }
  return filePath;
}

const PORT = Number(process.env.API_PORT || 3000);
const SAFE_FAILURE_CATEGORIES = new Set([
  'automation', 'form_validation', 'timeout', 'authentication', 'input_validation',
  'credit_check', 'installation_selection', 'navigation_or_load', 'api',
  'strict_locator', 'element_state', 'element_not_found', 'iframe_loading',
  'browser_disconnected', 'simulator', 'unexpected_transition'
]);

function createApp(options = {}) {
  const runAutomation =
    options.runAutomation || defaultRunAutomation;
  const isDefaultAutomationRunner = !options.runAutomation;

  const API_TOKEN =
    options.apiToken !== undefined
      ? options.apiToken
      : process.env.API_TOKEN;

  const app = express();
  const jweKeys = options.jweKeys || ensureServerKeyPair();

  const jobManager = options.jobManager || new JobManager({ filePath: options.jobStorePath });
  const jobEvents = options.jobEvents || new JobEvents();
  app.locals.jobManager = jobManager;
  app.locals.jobEvents = jobEvents;

  async function executeQueuedAutomation(automationInput, jobId, cleanup, monitorProgress = false) {
    automationInput.execution = { ...(automationInput.execution || {}), runId: jobId };
    try {
      const report = await runAutomation(automationInput, monitorProgress ? {
        onProgress: step => jobEvents.progress(jobId, step),
        onActivity: activity => jobEvents.activity(jobId, activity)
      } : undefined);
      if (!monitorProgress) return report;
      const events = jobEvents.replay(jobId);
      jobEvents.emit(jobId, {
        event: report?.status === 'completed' ? 'job.completed' : 'job.failed',
        status: report?.status === 'completed' ? 'completed' : 'failed',
        step: events.filter(event => event.event === 'job.progress').length,
        totalSteps: 10,
        progress: report?.status === 'completed' ? 100 : events.filter(event => event.event === 'job.progress').length * 10,
        stage: report?.status === 'completed' ? 'order_summary' : 'automation',
        message: report?.status === 'completed' ? 'Automation completed successfully' : 'Automation did not complete successfully',
        ...(report?.status === 'completed' ? { finalOrderSubmitted: report.finalOrderSubmitted === true || report.safetyCheckpoint?.finalOrderSubmitted === true } : { failureCode: 'AUTOMATION_FAILED' })
      });
      return report;
    } catch (error) {
      const failure = classifyError(error);
      const failureType = SAFE_FAILURE_CATEGORIES.has(error?.failureType)
        ? error.failureType
        : failure.type;
      if (error?.code === 'SENSITIVE_INPUT_EXPIRED') {
        try {
          saveApiFailureReport({
            runId: jobId,
            stage: 'sensitive_input_preflight',
            type: 'input_validation',
            code: 'SENSITIVE_INPUT_EXPIRED'
          });
        } catch {
          console.error('[API] Could not write sanitized expired-input report.');
        }
      }
      if (error && (typeof error === 'object' || typeof error === 'function')) {
        error.failureType = failureType;
        error.failureCode = error.code === 'AUTOMATION_TIMEOUT'
          ? 'AUTOMATION_TIMEOUT'
          : error.code === 'SENSITIVE_INPUT_EXPIRED'
            ? 'SENSITIVE_INPUT_EXPIRED'
            : failure.fieldFailure ? 'FIELD_VALIDATION_FAILED' : 'AUTOMATION_FAILED';
      }
      if (!monitorProgress) throw error;
      const recordedProgress = jobEvents.replay(jobId).filter(event => event.event === 'job.progress');
      const classified = classifyError(error);
      const failureCategory = SAFE_FAILURE_CATEGORIES.has(error?.failureType)
        ? error.failureType
        : classified.type;
      const safeFailedStages = new Map([
        ['Portal Login', 'portal_login'], ['Basic Information', 'basic_information'],
        ['Address Validation', 'address_validation'], ['Customer Qualification', 'customer_qualification'],
        ['Recommendations', 'recommendations'], ['Internet Offers', 'plan_selection'], ['Plan Selection', 'plan_selection'],
        ['Checkout Inspection', 'checkout'], ['Apply Customizations', 'product_customization'],
        ['Account Holder Forward', 'account_holder_qualification'],
        ['Demo Credit Check, Installation and Payment', 'installation_payment']
      ]);
      const knownCodes = new Set([
        'AUTOMATION_TIMEOUT', 'SENSITIVE_INPUT_EXPIRED', 'DOB_FORMAT_INVALID',
        'DOB_DATE_INVALID', 'TEST_CARD_UNSUPPORTED', 'TEST_CARD_EXPIRED',
        'IDENTITY_PAYLOAD_INCOMPLETE', 'PAYMENT_PAYLOAD_INCOMPLETE',
        'SENSITIVE_PAYLOAD_INVALID', 'SENSITIVE_TTL_INVALID'
      ]);
      const typeCodes = {
        simulator: 'SIMULATOR_FAILED', credit_check: 'CREDIT_CHECK_FAILED',
        installation_selection: 'INSTALLATION_FAILED', navigation_or_load: 'NAVIGATION_FAILED',
        authentication: 'AUTHENTICATION_FAILED', timeout: 'AUTOMATION_TIMEOUT',
        form_validation: 'FIELD_VALIDATION_FAILED'
      };
      const safeCode = knownCodes.has(error?.code) ? error.code : (typeCodes[failureCategory] || 'AUTOMATION_FAILED');
      const failedStep = isSafeWorkflowStep(error?.failureStep)
        ? error.failureStep
        : isSafeWorkflowStep(classified.step) ? classified.step : null;
      const failedStage = safeFailedStages.get(failedStep) || 'automation';
      const lastCompletedEvent = [...recordedProgress].reverse().find(event => event.stage);
      const sensitiveValues = [
        ...Object.values(automationInput.customer || {}),
        automationInput.accountHolder?.contact?.phone,
        automationInput.accountHolder?.contact?.email,
        ...Object.values(automationInput.sensitiveData?.identity || {}),
        ...Object.values(automationInput.sensitiveData?.payment || {}),
        process.env.PORTAL_USERNAME,
        process.env.PORTAL_PASSWORD,
        API_TOKEN
      ].filter(value => typeof value === 'string' && value.length >= 2);
      const portalMessages = sanitizePortalMessages(error?.portalMessages || [], sensitiveValues);
      const failureMessage = portalMessages[0] || (typeof error?.failureMessage === 'string'
        ? sanitizePortalMessages([error.failureMessage], sensitiveValues)[0]
        : null);
      const stageLabel = failedStep || failedStage.replaceAll('_', ' ');
      jobEvents.emit(jobId, {
        event: 'job.failed', status: 'failed', step: recordedProgress.length,
        totalSteps: 10, progress: recordedProgress.length * 10,
        stage: failedStage,
        failedStage,
        failedStep: failedStep || stageLabel,
        failureCategory,
        failureCode: safeCode,
        ...(lastCompletedEvent ? { lastCompletedStage: lastCompletedEvent.stage } : {}),
        message: failureMessage || `Automation failed during ${stageLabel} (${failureCategory}).`
      });
      throw error;
    } finally {
      if (typeof cleanup === 'function') cleanup();
    }
  }

  app.use(express.json({
    limit: '32kb'
  }));

  app.get('/demo', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.sendFile(path.resolve(__dirname, '..', 'websocket-demo.html'));
  });

  app.get('/demo/scenarios/:filename', (req, res) => {
    const filename = req.params.filename;
    if (!/^scenario-0[1-7]-[a-z-]+\.json$/.test(filename)) {
      return res.status(404).json({ status: 'not_found', message: 'Scenario was not found.' });
    }
    const scenarioPath = path.resolve(__dirname, '..', 'test-data', 'scenarios', filename);
    if (!fs.existsSync(scenarioPath)) return res.status(404).json({ status: 'not_found', message: 'Scenario was not found.' });
    res.set('Cache-Control', 'no-store');
    return res.sendFile(scenarioPath);
  });

  app.post('/demo-api/jobs', async (req, res) => {
    const origin = req.get('origin');
    let sameLoopbackOrigin = false;
    try {
      const parsedOrigin = new URL(origin);
      const expectedOrigin = new URL(`${req.secure ? 'https' : 'http'}://${req.get('host')}`);
      sameLoopbackOrigin = ['localhost', '127.0.0.1'].includes(parsedOrigin.hostname) &&
        parsedOrigin.origin === expectedOrigin.origin;
    } catch { /* Requests without a valid same-origin header are rejected. */ }
    if (!sameLoopbackOrigin) {
      return res.status(403).json({ status: 'rejected', message: 'The local demo accepts same-origin requests only.' });
    }
    if (!API_TOKEN) {
      return res.status(503).json({ status: 'error', message: 'API authentication is not configured.' });
    }
    if (!req.body || typeof req.body !== 'object' || !req.body.order || typeof req.body.sensitiveJwe !== 'string') {
      return res.status(400).json({ status: 'invalid_request', message: 'Order and encrypted sensitive payload are required.' });
    }
    try {
      const upstream = await fetch(`http://127.0.0.1:${req.socket.localPort}/api/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: req.body.order, sensitiveJwe: req.body.sensitiveJwe })
      });
      const result = await upstream.json();
      res.set('Cache-Control', 'no-store');
      return res.status(upstream.status).json(result);
    } catch {
      return res.status(502).json({ status: 'error', message: 'Automation service could not be reached.' });
    }
  });

  // ----------------------------------------------------------
  // HEALTH CHECK
  // ----------------------------------------------------------

  app.get('/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'AllConnect Order Automation API',
      automationRunning: jobManager.isRunning,
      queuedJobs: jobManager.queueLength,
      activeJobId: jobManager.activeId
    });
  });

  // Public key distribution: the public key is not secret. The matching
  // private key remains on this backend and is never returned by an endpoint.
  app.get('/api/crypto/public-key', (req, res) => {
    res.status(200).json({
      algorithm: 'RSA-OAEP-256',
      encryption: 'A256GCM',
      kid: jweKeys.kid,
      publicKey: jweKeys.publicKey
    });
  });

  // ----------------------------------------------------------
  // API AUTHENTICATION
  // ----------------------------------------------------------

  function authenticateApiToken(req, res, next) {
    if (!API_TOKEN) {
      return res.status(503).json({
        status: 'error',
        message: 'API authentication is not configured.'
      });
    }

    const authorization = req.headers.authorization || '';
    const expectedToken = `Bearer ${API_TOKEN}`;

    const receivedBuffer = Buffer.from(authorization);
    const expectedBuffer = Buffer.from(expectedToken);

    const valid =
      receivedBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(receivedBuffer, expectedBuffer);

    if (!valid) {
      return res.status(401).json({
        status: 'error',
        message: 'Unauthorized.'
      });
    }

    next();
  }

  // ----------------------------------------------------------
  // SUBMIT A SCENARIO WITH CLIENT-SIDE ENCRYPTED SENSITIVE INPUT
  // ----------------------------------------------------------

  app.post('/api/scenarios/run', authenticateApiToken, async (req, res) => {
    if (jobManager.isRunning || jobManager.queueLength > 0) {
      return res.status(409).json({ status: 'rejected', message: 'Another automation run is already in progress.' });
    }

    let automationInput;
    let decryptedSensitiveData;
    try {
      if (!req.body || typeof req.body !== 'object' || !req.body.order || typeof req.body.sensitiveJwe !== 'string') {
        throw new Error('Scenario order and encrypted sensitive payload are required.');
      }
      automationInput = mapOrderToAutomationInput(req.body.order);
      const sensitiveData = decryptJwe(req.body.sensitiveJwe, jweKeys.privateKey, jweKeys.kid);
      decryptedSensitiveData = sensitiveData;
      validateSensitivePayload(sensitiveData, req.body.order);
      automationInput.sensitiveData = sensitiveData;
      if (typeof options.requestSensitiveRefresh === 'function') {
        automationInput.requestSensitiveRefresh = async () => {
          const refreshed = await options.requestSensitiveRefresh(req.body.order);
          validateSensitivePayload(refreshed, req.body.order);
          return refreshed;
        };
      }
      validateInput(automationInput, { requireSensitiveData: true });
    } catch (error) {
      zeroSensitivePayload(decryptedSensitiveData);
      const expired = error.code === 'SENSITIVE_INPUT_EXPIRED';
      const failureType = classifyError(error).type;
      const failureCode = safeFailureCode(error);
      const runId = crypto.randomUUID();
      let reportPath = null;
      try {
        reportPath = saveApiFailureReport({
          runId,
          stage: 'input_validation',
          type: expired ? 'input_validation' : failureType,
          code: failureCode
        });
      } catch (reportError) {
        console.error('[API] Could not write sanitized validation report.');
      }
      console.error(`[API] Scenario rejected before browser start. Run ID: ${runId} Stage: input_validation Code: ${failureCode}`);
      return res.status(expired ? 428 : 400).json({
        runId,
        status: expired ? 'sensitive_input_expired' : 'invalid_scenario',
        failureType: expired ? 'input_validation' : failureType,
        failureStage: 'input_validation',
        failureCode,
        reportSaved: Boolean(reportPath),
        message: expired ? 'Sensitive input expired. Enter the required details again.' : 'Scenario validation or encrypted-input verification failed.'
      });
    }

    const queued = jobManager.enqueue(() => executeQueuedAutomation(automationInput, queued.job.id, () => zeroSensitivePayload(decryptedSensitiveData)), { source: 'legacy_scenario_api' });
    const runId = queued.job.id;
    try {
      const completion = await queued.completion;
      if (completion.error) throw completion.error;
      const report = completion.report || {};
      return res.status(200).json({
        runId,
        status: report.status || 'unknown',
        summary: report.summary || {},
        steps: report.steps || [],
        safetyCheckpoint: report.safetyCheckpoint || {}
      });
    } catch (error) {
      const failure = classifyError(error);
      const failureType = failure.type;
      let reportPath = null;
      try {
        // runAutomation normally writes its detailed sanitized report. This
        // fallback covers failures before its report lifecycle is initialized.
        reportPath = saveApiFailureReport({
          runId,
          stage: 'automation',
          type: failureType,
          code: 'AUTOMATION_FAILED'
        });
      } catch (reportError) {
        console.error('[API] Could not write sanitized automation failure report.');
      }
      console.error(`[API] Scenario automation failed. Run ID: ${runId} Type: ${failureType}`);
      return res.status(500).json({
        runId,
        status: 'failed',
        failureType,
        failureStage: 'automation',
        failureCode: error.code === 'AUTOMATION_TIMEOUT' ? 'AUTOMATION_TIMEOUT' : failure.fieldFailure ? 'FIELD_VALIDATION_FAILED' : 'AUTOMATION_FAILED',
        failureStep: failure.step || null,
        fieldFailure: failure.fieldFailure || null,
        ...(error.portalMessages?.length ? { portalMessages: error.portalMessages } : {}),
        reportSaved: Boolean(reportPath),
        message: failure.fieldFailure?.message || 'Scenario automation failed. Check the local execution report.'
      });
    } finally {
      zeroSensitivePayload(decryptedSensitiveData);
    }
  });

  // ----------------------------------------------------------
  // ASYNC JOB API: queued execution and persistent job history
  // ----------------------------------------------------------

  app.post('/api/jobs', authenticateApiToken, async (req, res) => {
    let automationInput;
    let decryptedSensitiveData;
    try {
      if (!req.body || typeof req.body !== 'object' || !req.body.order || typeof req.body.sensitiveJwe !== 'string') {
        throw new Error('Scenario order and encrypted sensitive payload are required.');
      }
      automationInput = mapOrderToAutomationInput(req.body.order);
      decryptedSensitiveData = decryptJwe(req.body.sensitiveJwe, jweKeys.privateKey, jweKeys.kid);
      validateSensitivePayload(decryptedSensitiveData, req.body.order);
      automationInput.sensitiveData = decryptedSensitiveData;
      if (typeof options.requestSensitiveRefresh === 'function') {
        automationInput.requestSensitiveRefresh = async () => {
          const refreshed = await options.requestSensitiveRefresh(req.body.order);
          validateSensitivePayload(refreshed, req.body.order);
          return refreshed;
        };
      }
      validateInput(automationInput, { requireSensitiveData: true });
    } catch (error) {
      zeroSensitivePayload(decryptedSensitiveData);
      const expired = error.code === 'SENSITIVE_INPUT_EXPIRED';
      return res.status(expired ? 428 : 400).json({
        status: expired ? 'sensitive_input_expired' : 'invalid_scenario',
        failureStage: 'input_validation',
        failureCode: safeFailureCode(error),
        message: expired ? 'Sensitive input expired. Enter the required details again.' : 'Scenario validation or encrypted-input verification failed.'
      });
    }

    try {
      const queued = jobManager.enqueue(() => executeQueuedAutomation(automationInput, queued.job.id, () => zeroSensitivePayload(decryptedSensitiveData), true), { source: 'async_scenario_api', onCancel: () => {
        zeroSensitivePayload(decryptedSensitiveData);
        jobEvents.emit(queued.job.id, { event: 'job.cancelled', status: 'cancelled', message: 'Queued automation job was cancelled.' });
      } });
      const subscriptionTicket = jobEvents.issueTicket(queued.job.id);
      jobEvents.emit(queued.job.id, { event: 'job.queued', status: 'queued', message: 'Automation job accepted and queued.' });
      return res.status(202).json({
        jobId: queued.job.id,
        status: queued.job.status,
        statusUrl: `/api/jobs/${queued.job.id}`,
        subscriptionTicket,
        message: 'Automation job accepted and queued.'
      });
    } catch (error) {
      zeroSensitivePayload(decryptedSensitiveData);
      const full = error.code === 'JOB_QUEUE_FULL';
      return res.status(full ? 429 : 500).json({
        status: 'rejected',
        failureCode: full ? 'JOB_QUEUE_FULL' : 'JOB_ENQUEUE_FAILED',
        message: full ? 'Automation queue is full. Try again later.' : 'Automation job could not be queued.'
      });
    }
  });

  app.get('/api/jobs', authenticateApiToken, (req, res) => {
    const limit = Number.parseInt(req.query.limit, 10) || 50;
    return res.status(200).json({ jobs: jobManager.list(limit), queueLength: jobManager.queueLength, automationRunning: jobManager.isRunning });
  });

  app.get('/api/jobs/:jobId', authenticateApiToken, (req, res) => {
    const job = jobManager.get(req.params.jobId);
    if (!job) return res.status(404).json({ status: 'not_found', message: 'Job was not found.' });
    return res.status(200).json({ job });
  });

  app.post('/api/jobs/:jobId/cancel', authenticateApiToken, (req, res) => {
    const cancelled = jobManager.cancel(req.params.jobId);
    if (!cancelled) {
      const job = jobManager.get(req.params.jobId);
      if (!job) return res.status(404).json({ status: 'not_found', message: 'Job was not found.' });
      return res.status(409).json({ status: job.status, message: 'Only queued jobs can be cancelled.' });
    }
    return res.status(200).json({ job: jobManager.get(req.params.jobId) });
  });

  // ----------------------------------------------------------
  // SUBMIT ORDER (non-sensitive API workflow)
  // ----------------------------------------------------------

  app.post(
    '/api/orders',
    authenticateApiToken,
    async (req, res) => {
      if (isDefaultAutomationRunner) {
        return res.status(400).json({
          status: 'encrypted_input_required',
          message: 'Use POST /api/scenarios/run with a JWE-encrypted sensitive payload.'
        });
      }
      if (jobManager.isRunning || jobManager.queueLength > 0) {
        return res.status(409).json({
          status: 'rejected',
          message: 'Another automation run is already in progress.'
        });
      }

      let automationInput;

      try {
        automationInput = mapOrderToAutomationInput(req.body);

        // Validate before browser automation starts.
        validateInput(automationInput);

      } catch (error) {
        return res.status(400).json({
          status: 'invalid_order',
          message: 'Order validation failed.'
        });
      }

      const queued = jobManager.enqueue(() => executeQueuedAutomation(automationInput, queued.job.id), { source: 'legacy_order_api' });
      const runId = queued.job.id;

      console.log(
        `\n[API] Order automation started. Run ID: ${runId}`
      );

      try {
        const completion = await queued.completion;
        if (completion.error) throw completion.error;
        const report = completion.report || {};

        console.log(
          `[API] Order automation finished. Run ID: ${runId}`
        );

        return res.status(200).json({
          runId,
          status: report.status || 'unknown',
          summary: report.summary || {},
          steps: report.steps || [],
          safetyCheckpoint: report.safetyCheckpoint || {
            creditCheckPerformed: false,
            paymentPerformed: false,
            installationConfirmed: false,
            finalOrderSubmitted: false
          }
        });

      } catch (error) {
        const failure = classifyError(error);
        console.error(`[API] Automation failed. Run ID: ${runId} Type: ${failure.type}`);

        return res.status(500).json({
          runId,
          status: 'failed',
          failureType: failure.type,
          failureCode: error.code === 'AUTOMATION_TIMEOUT' ? 'AUTOMATION_TIMEOUT' : failure.fieldFailure ? 'FIELD_VALIDATION_FAILED' : 'AUTOMATION_FAILED',
          failureStep: failure.step || null,
          fieldFailure: failure.fieldFailure || null,
        ...(error.portalMessages?.length ? { portalMessages: error.portalMessages } : {}),
          message: failure.fieldFailure?.message || 'Automation failed. Check the local server logs and execution reports.'
        });

      } finally {
        // The job manager owns the single-worker lifecycle and releases the slot.
      }
    }
  );

  // ----------------------------------------------------------
  // ERROR HANDLING
  // ----------------------------------------------------------

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    if (error instanceof SyntaxError && error.status === 400) {
      return res.status(400).json({
        status: 'invalid_json',
        message: 'Request body contains invalid JSON.'
      });
    }

    if (error.type === 'entity.too.large') {
      return res.status(413).json({
        status: 'error',
        message: 'Request body exceeds the 32 KB limit.'
      });
    }

    console.error('[API] Request error:', classifyError(error).type);

    return res.status(500).json({
      status: 'error',
      message: 'Internal server error.'
    });
  });

  return app;
}

// ------------------------------------------------------------
// START SERVER
// ------------------------------------------------------------

function startServer() {
  const app = createApp();

  const server = http.createServer(app);
  attachWebSocket(server, app.locals.jobManager, app.locals.jobEvents, process.env.API_TOKEN);
  server.listen(PORT, '127.0.0.1', () => {
    console.log('\n======================================');
    console.log(' ALLCONNECT AUTOMATION API');
    console.log('======================================');
    console.log(`Server running on port ${PORT}`);
    console.log(`Health: http://localhost:${PORT}/health`);
    console.log(`Orders: POST http://localhost:${PORT}/api/orders`);
    console.log(`Scenario JWE: POST http://localhost:${PORT}/api/scenarios/run`);
    console.log(`Async jobs: POST/GET http://localhost:${PORT}/api/jobs`);
    console.log('JWE public key: GET http://localhost:${PORT}/api/crypto/public-key');
    console.log('======================================\n');
  });

  let shuttingDown = false;
  const shutdown = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[API] ${signal} received. Stopping new requests, cancelling queued jobs, and waiting for the active browser to clean up...`);
    app.locals.jobManager.cancelQueued();
    const maxRuntime = Number.parseInt(process.env.AUTOMATION_MAX_RUNTIME_MS, 10) || 900000;
    const forceTimer = setTimeout(() => {
      console.error('[API] Graceful shutdown deadline reached; closing remaining HTTP connections.');
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    }, Math.min(Math.max(maxRuntime + 30000, 60000), 3660000));
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    let httpClosed = false;
    let jobsIdle = false;
    let shutdownError = null;
    const finishShutdown = () => {
      if (!httpClosed || !jobsIdle) return;
      clearTimeout(forceTimer);
      if (shutdownError) {
        console.error('[API] Server shutdown encountered an error.');
        process.exitCode = 1;
      } else {
        console.log('[API] Server and automation worker stopped cleanly.');
      }
    };
    server.close(error => {
      shutdownError = error || null;
      httpClosed = true;
      finishShutdown();
    });
    app.locals.jobManager.waitForIdle().then(() => {
      jobsIdle = true;
      finishShutdown();
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}

function attachWebSocket(server, jobManager, jobEvents, apiToken = process.env.API_TOKEN) {
  const sockets = new WebSocket.Server({ noServer: true, maxPayload: 1024 });
  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const jobId = url.searchParams.get('jobId');
    const ticket = url.searchParams.get('ticket');
    const authorization = request.headers.authorization;
    let validApiToken = false;
    if (apiToken && typeof authorization === 'string') {
      const received = Buffer.from(authorization);
      const expected = Buffer.from(`Bearer ${apiToken}`);
      validApiToken = received.length === expected.length && crypto.timingSafeEqual(received, expected);
    }
    if (!jobId || !jobManager.get(jobId) || !jobEvents.authorize(jobId, ticket) || (authorization && !validApiToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, client => sockets.emit('connection', client, jobId));
  });
  sockets.on('connection', (client, jobId) => {
    let closed = false;
    const send = event => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > 1024 * 1024) return client.terminate();
      client.send(JSON.stringify(event), error => {
        if (error) return client.terminate();
        if (['job.completed', 'job.failed', 'job.cancelled'].includes(event.event) && client.readyState === WebSocket.OPEN) client.close(1000, 'Job finished');
      });
    };
    const queued = [];
    let replaying = true;
    const unsubscribe = jobEvents.subscribe(jobId, event => replaying ? queued.push(event) : send(event));
    const replay = jobEvents.replay(jobId);
    for (const event of replay) send(event);
    replaying = false;
    const lastSequence = replay[replay.length - 1]?.sequence || 0;
    for (const event of queued) if (event.sequence > lastSequence) send(event);
    const last = replay[replay.length - 1];
    if (last && ['job.completed', 'job.failed', 'job.cancelled'].includes(last.event)) client.close(1000, 'Job finished');
    const heartbeat = setInterval(() => {
      if (client.isAlive === false) return client.terminate();
      client.isAlive = false;
      client.ping();
    }, 30000);
    client.isAlive = true;
    client.on('pong', () => { client.isAlive = true; });
    client.on('message', () => client.close(1008, 'Monitoring only'));
    client.on('close', () => { if (closed) return; closed = true; clearInterval(heartbeat); unsubscribe(); });
    client.on('error', () => client.terminate());
  });
  return sockets;
}

// Only start listening when this file is run directly.
if (require.main === module) {
  startServer();
}

module.exports = {
  createApp,
  startServer,
  safeFailureCode,
  saveApiFailureReport,
  attachWebSocket
};
