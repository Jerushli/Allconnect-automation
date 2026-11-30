'use strict';

process.env.CONCERT_MATRIX_RUN = 'true';
process.env.HEADLESS = 'true';
process.env.CLOSE_BROWSER_AFTER_RUN = 'true';
// Keep a single stalled simulator case from blocking the rest of the matrix.
// Four minutes preserves the requested 60s/90s delay cases and bounded retries.
process.env.AUTOMATION_MAX_RUNTIME_MS = process.env.CONCERT_CASE_MAX_RUNTIME_MS || '240000';

const fs = require('fs');
const path = require('path');
const { mapOrderToAutomationInput } = require('../src/orderMapper');
const { runAutomation, validateInput } = require('../src/main');
const { SENSITIVE_TTL_MS } = require('../src/sensitiveInput');
const { sanitizePortalMessages } = require('../src/diagnostics');

const projectRoot = path.resolve(__dirname, '..');
const attachmentPath = process.argv[2] || path.join(projectRoot, 'test-data', 'concert-cases.txt');
const templatePath = path.join(projectRoot, 'test-data', 'scenarios', 'scenario-07-concert-test.json');
const reportsPath = path.join(projectRoot, 'reports');

function persistMatrixResult(filePath, results, result) {
  results.push(result);
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ total: results.length, results }, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

function loadCases() {
  const rows = fs.readFileSync(attachmentPath, 'utf8')
    .split(String.fromCharCode(10))
    .map(line => line.split(String.fromCharCode(9)))
    .filter(row => /^[APICKTS]\d+$/.test(row[0] || '') && row.length === 5);
  return rows.map(([id, field, value, expected, where]) => ({
    id: id.trim(), field: field.trim(), value: value.trim(),
    expected: expected.trim(), where: where.trim()
  }));
}

function applyCase(order, testCase) {
  const { id, field, value } = testCase;
  if (field === 'Service zip code') order.customer.zipCode = value;
  else if (field === 'Last name') order.customer.lastName = value;
  else if (field === 'First name') order.customer.firstName = value;
  else if (field.startsWith('SSN')) {
    order.accountHolder.ezEnroll = false;
    order._identity = { ssn: value, dob: '01/02/1990' };
  } else if (field.startsWith('Date of birth')) {
    order.accountHolder.ezEnroll = false;
    order._identity = { ssn: '123456789', dob: value };
  } else if (field.startsWith('Card')) {
    order.accountHolder.ezEnroll = true;
    order.paymentOptions = { billingAddressSameAsService: true };
    if (id === 'K12') order._expiry = { month: '01', year: '2020' };
    if (id === 'K16') order._emptyCardName = true;
    order._cardNumber = value === 'name on card empty' || value === '3 failed tries' || value === 'expiry in the past'
      ? (id === 'K11' || id === 'K17' ? '4000000000000127' : '4111111111111111')
      : value.replace(/[ -]/g, '');
  }

  if (id === 'A2') order.customer.unitNumber = '';
  if (id === 'A3') { order.provider = 'ProviderVZ'; order.speedMbps = 5000; order.plan.monthlyPrice = 110; }
  if (id === 'A4') { order.speedMbps = 300; order.plan.monthlyPrice = 40; }
  if (id === 'A5') order.customer.streetAddress = 'PO Box 123';
  if (id === 'P3') order.phoneService = true;
  if (id === 'P4') order.checkout.nowTv = true;
  // The $150 amount is the simulator's observed installation variation. Keep
  // the requested plan's base installation fee intact so plan verification
  // reaches Installation & Payment and can observe the trigger there.
  if (id === 'P10') order.installation.type = 'professional_installation';
  if (id === 'I3' || id === 'I2') order.installation.type = 'professional_installation';
  if (id === 'I1') order.installation.type = 'standard_shipping';
  if (['P8','S5'].includes(id)) { order.speedMbps = 500; order.plan.monthlyPrice = 50; }
  if (id === 'C1' || id === 'C2' || id === 'C4') order.accountHolder.isExistingProviderCustomer = true;
  if (id === 'C3') { order.customerType = 'New'; order.customer.moving = 'Yes'; order.customer.moveInDate = '12/01/2026'; }
  if (id === 'C5') {
    order.accountHolder.isAccountHolder = false;
  }
  if (id === 'P11' || id === 'P13') order.speedMbps = 1000;
  if (id === 'P11' || id === 'P13') order.plan.monthlyPrice = 60;
  // The simulator renders the autopay offer as $39.99*, but its strict
  // selection metadata currently exposes that same offer as $40.00. Keep
  // selection strict and use the observed metadata price; the case verdict
  // still requires the rendered $39.99/$44.99 autopay difference.
  if (id === 'P12') { order.plan.monthlyPrice = 40; order.accountHolder.automaticPayments = false; }
  if (id === 'P2') order.plan.monthlyPrice = 40;
  if (id === 'P12') order.accountHolder.automaticPayments = false;
  if (id === 'P14') order.provider = 'ProviderXX';
  return order;
}

function makeSensitiveData(order, testCase) {
  const now = Date.now();
  const payload = {
    version: 1,
    issuedAt: now,
    expiresAt: now + SENSITIVE_TTL_MS,
    scenario: order.accountHolder.ezEnroll ? 'ez-enroll-card' : 'credit-check-identity'
  };
  if (order.accountHolder.ezEnroll) {
    let cardType = 'Visa';
    if (testCase.id === 'K15') cardType = 'American Express';
    if (testCase.id === 'K8' || testCase.id === 'K9' || testCase.id === 'K11' || testCase.id === 'K13' || testCase.id === 'K14' || testCase.id === 'K18' || testCase.id === 'K19' || testCase.id === 'K20' || testCase.id === 'K21') cardType = 'Visa';
    payload.testCaseId = testCase.id;
    payload.payment = {
      cardType,
      cardHolderName: order._emptyCardName ? '' : 'Demo Tester',
      cardNumber: order._cardNumber,
      expirationMonth: order._expiry?.month || '12',
      expirationYear: order._expiry?.year || String(new Date(now).getFullYear() + 2),
      cvv: testCase.id === 'K11' || testCase.id === 'K17' ? '000' : '123'
    };
  } else {
    payload.identity = order._identity || { ssn: '123456789', dob: '01/02/1990' };
  }
  delete order._identity;
  delete order._cardNumber;
  delete order._expiry;
  delete order._emptyCardName;
  return payload;
}

async function runOne(testCase, template) {
  const order = applyCase(JSON.parse(JSON.stringify(template)), testCase);
  if (testCase.extra) applyCase(order, testCase.extra);
  const input = mapOrderToAutomationInput(order);
  input.sensitiveData = makeSensitiveData(order, testCase);
  const runId = require('crypto').randomUUID();
  input.execution.runId = runId;
  const originalLog = console.log;
  const originalError = console.error;
  const portalMessages = [];
  const planCards = [];
  const visibleOffers = [];
  const providers = new Set();
  const sensitiveValues = [
    ...Object.values(order.customer || {}),
    ...Object.values(input.sensitiveData?.identity || {}),
    ...Object.values(input.sensitiveData?.payment || {})
  ].filter(value => typeof value === 'string' && value.length >= 3);
  const swallow = (...args) => {
    if (args[0] === '[PORTAL ERROR]' && typeof args[1] === 'string') portalMessages.push(args[1]);
    if (args[0] === 'Hidden data:' && ['ProviderXX','ProviderVZ'].includes(args[1]?.providerName)) providers.add(args[1].providerName);
    if (args[0] === 'Visible text:' && typeof args[1] === 'string') {
      const safe = sanitizePortalMessages([args[1]], sensitiveValues)[0];
      if (safe) planCards.push(safe.slice(0, 600));
    }
  };
  console.log = swallow;
  console.error = swallow;
  const observations = new Set();
  const started = Date.now();
  let thrown = null;
  try {
    validateInput(input);
    const { observeConcert, exerciseCase } = require('./observe-concert');
    await runAutomation(input, {
      onPage: async page => {
        await observeConcert(page, observations);
      },
      onOffers: async page => {
        for (const button of await page.locator('input.ViewDetailsBtn:visible').all()) {
          const card = await button.evaluate(element => {
            let parent = element;
            let text = '';
            let hidden = '';
            for (let level = 0; level < 10 && parent; level++, parent = parent.parentElement) {
              const candidate = parent.querySelector('.singleHiddenJson');
              if ((parent.innerText || '').length > 20 && candidate) {
                text = parent.innerText;
                hidden = candidate.getAttribute('value');
                break;
              }
            }
            let provider = '';
            try { provider = JSON.parse(hidden || '{}').providerName || ''; } catch {}
            return { text: text.slice(0, 500), provider };
          });
          visibleOffers.push(card);
        }
        if (['A3', 'A4'].includes(testCase.id)) {
          observations.add(testCase.id);
          return true;
        }
      },
      exercise: (stage, page, control) => exerciseCase(testCase.id, stage, page, control, observations)
    });
  } catch (error) {
    thrown = error;
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }

  const reportName = fs.readdirSync(reportsPath)
    .filter(name => name.startsWith('execution-report-') && name.endsWith(runId + '.json'))
    .sort()
    .at(-1);
  let report = null;
  if (reportName) {
    try { report = JSON.parse(fs.readFileSync(path.join(reportsPath, reportName), 'utf8')); } catch {}
  }
  const outcome = {
    caseId: testCase.id,
    expectedBehavior: testCase.expected,
    observations: [...observations],
    requestedMonthlyPrice: Number(input.plan?.monthlyPrice),
    status: report?.status || (thrown ? 'blocked_before_browser' : 'unknown'),
    creditApproved: report?.creditCheck?.approved === true,
    paymentAdvanced: report?.payment?.cardDetailsEntered === true && report?.payment?.forwardClicked === true,
    stage: report?.orderSummaryReached ? 'Order Summary' : report?.summary?.failedStep || report?.summary?.lastReachedStep || null,
    failureType: report?.error?.failure?.type || thrown?.code || null,
    failureMessage: report?.error?.failureMessage || null,
    portalMessages: report?.error?.portalMessages || portalMessages,
    planCards,
    visibleOffers,
    providers: [...providers],
    orderSummaryPriceAmounts: report?.orderSummaryVerification?.priceAmounts || [],
    serviceAvailabilityEvidence: report?.serviceAvailabilityEvidence || {},
    checkoutEvidence: report?.checkoutEvidence || {},
    durationMs: Date.now() - started,
    orderSummaryReached: report?.orderSummaryReached === true,
    finalOrderSubmitted: report?.finalOrderSubmitted === true
  };
  const text = outcome.portalMessages.length
    ? outcome.portalMessages.join(' | ')
    : outcome.failureMessage || 'no matching portal error captured';
  let verdict = 'BLOCKED / UNVERIFIED';
  try { verdict = require('./concert-verdict').caseOutcome(outcome).verdict; }
  catch { outcome.failureType = outcome.failureType || 'case_evaluation'; }
  originalLog(`[CASE ${outcome.caseId}] verdict=${verdict}; expected=${testCase.expected}; actual=${outcome.status}; stage=${outcome.stage || 'preflight'}; failure=${outcome.failureType || 'none'}; message=${text}`);
  return outcome;
}

async function main() {
  if (!fs.existsSync(reportsPath)) fs.mkdirSync(reportsPath, { recursive: true, mode: 0o700 });
  const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const selectedIds = process.env.CONCERT_CASE_IDS
    ? new Set(process.env.CONCERT_CASE_IDS.split(',').map(id => id.trim()).filter(Boolean))
    : null;
  const table = loadCases();
  if (process.env.CONCERT_COMBINATION === 'true') {
    const price = table.find(row => row.id === 'P1');
    const credit = table.find(row => row.id === 'K1');
    table.push({ ...price, id: 'P1+K1', expected: 'Checkout price $5 higher and credit approved', extra: credit });
  }
  const cases = table.filter(testCase => !selectedIds || selectedIds.has(testCase.id));
  if (!cases.length || (selectedIds && cases.length !== selectedIds.size)) throw new Error('Unknown or empty Concert case selection');
  const output = path.join(reportsPath, `concert-case-matrix-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const results = [];
  for (const testCase of cases) {
    console.log(`[START ${testCase.id}]`);
    let result;
    try { result = await runOne(testCase, template); }
    catch (error) {
      console.error(`[RUNNER ERROR ${testCase.id}] ${error.code || error.name || 'unknown'} ${require('../src/diagnostics').sanitizePortalMessages([error.message])[0] || ''}`);
      result = { caseId: testCase.id, expectedBehavior: testCase.expected, status: 'runner_error', stage: 'case_runner', observations: [], portalMessages: [], planCards: [], failureType: error.code || 'case_runner_error' };
    }
    try { persistMatrixResult(output, results, result); }
    catch (error) {
      console.error(`Could not persist case ${testCase.id}.`);
      process.exitCode = 1;
      throw error;
    }
  }
  const withPortalMessages = results.filter(result => result.portalMessages.length).length;
  console.log(`[MATRIX COMPLETE] ${results.length} cases executed; ${withPortalMessages} cases displayed portal messages; report=${output}`);
}

if (require.main === module) {
  main().catch(error => {
    console.error('CASE MATRIX FAILED:', error.code || error.name || 'unknown');
    process.exitCode = 1;
  });
}

module.exports = { persistMatrixResult };
