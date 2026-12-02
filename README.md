# AllConnect Internet Order Automation

Node.js and Playwright automation for the AllConnect simulated internet-order portal. Scenario JSON controls the customer, qualification, provider, plan, checkout customizations, account-holder answers, and installation choice. SSN, DOB, and simulator test-card details are collected interactively at run time and are never stored in scenario JSON.

## Current completion boundary

The protected demo workflow runs through the simulator's final authorization step and stops at a verified **Order Summary**. The scenario's `execution.submitDemoOrder: true` and the local `ALLOW_DEMO_ORDER_SUBMISSION=true` setting are both required only to click the simulator's `Submit Order` control that transitions to the summary page. This is a simulator UI transition, not a real order submission. The automation does not click a separate Place Order control, does not process a real payment, does not confirm a real installation, and always reports `finalOrderSubmitted: false`. The report keeps `orderSummaryReached`, `placeOrderClicked`, `paymentPerformed`, `installationConfirmed`, and `finalOrderSubmitted` as separate facts.

The payment page is exercised only with supported synthetic simulator card values. Do not enter real identity or payment details. A live run is still required to verify the portal's current UI behavior.

## Architecture

```text
Scenario JSON ──> scenarioRunner (CLI client)
                         │
                         ├── asks for required sensitive values with masked input
                         ├── fetches local backend public key
                         ├── creates JWE Compact Serialization
                         │      RSA-OAEP-256 wraps a fresh AES-256 key
                         │      A256GCM encrypts the sensitive payload
                         │
                         ▼ HTTP over loopback
                  Local Express backend
                         ├── holds RSA private key in .local-keys/
                         ├── decrypts and validates JWE
                         ├── enforces the seven-minute expiry
                         ├── queues jobs through one browser worker
                         ├── persists sanitized job history in .data/
                         └── passes values in memory to Playwright
                                      │
                                      ▼
                            AllConnect demo portal
                            (normal form-field values)
```

**Important boundary:** this repository contains the local automation Express backend, not the source code for the external AllConnect portal backend. The JWE protects sensitive values from the CLI scenario client to this project's local Express backend. Playwright must decrypt/use the values in memory to populate the portal's ordinary form controls. The portal itself has not been shown to accept JWE directly. If the team lead intended the portal's own backend to be the JWE recipient, that portal must provide its public key and a JWE-aware endpoint; this repository does not contain that integration.

## Encryption design

- JWE Compact Serialization, five segments.
- Key management: `RSA-OAEP-256` (server RSA public key wraps a fresh random 256-bit AES content-encryption key for each JWE).
- Content encryption: `A256GCM` with a fresh 96-bit IV and authenticated tag.
- Protected header contains `alg`, `enc`, `kid`, and `typ`.
- The private key stays in `.local-keys/server-private.pem` on the local Express backend. It is ignored by Git and must never be shared or included in a project ZIP.
- The client retrieves only the public key from `GET /api/crypto/public-key`.
- Sensitive payloads are kept in memory and are not written to scenario JSON, reports, or a persistent sensitive-data folder.
- The encrypted payload expires exactly seven minutes after the final required input is entered. Expired input is rejected; if expiry occurs before a sensitive field is used during an interactive scenario run, the runner asks for fresh input and sends a new JWE.
- The scenario runner uses masked terminal input. For EZ-Enroll Yes, it accepts the synthetic simulator test-card values `4242424242424242` or `4111111111111111` only. Do not enter real card information.

## Install and configure

PowerShell:

```powershell
cd C:\Users\mandr\OneDrive\Desktop\allconnect-automation
npm install
npx playwright install chromium
Copy-Item .env.example .env
```

Set `PORTAL_URL` and `PORTAL_PASSWORD` in `.env`. Keep `.env` private.

Generate the backend RSA key pair once:

```powershell
npm run keys:generate
```

This creates `.local-keys/server-private.pem` and `.local-keys/server-public.pem`. The private key is the local Express backend's key; the client obtains the public key through the backend endpoint. Back up the private key securely. If it is lost, previously created JWE messages cannot be decrypted.

## Run a scenario

Interactive scenario selection:

```powershell
npm run scenario
```

Run a particular scenario:

```powershell
npm run scenario -- 4
```

The runner displays scenario choices, then prompts only for the sensitive values needed by the selected scenario:

- **EZ-Enroll No:** masked SSN and DOB for the credit-check form.
- **EZ-Enroll Yes:** masked synthetic cardholder name, supported test-card number, expiry month/year, and CVV for the payment form.

The values are encrypted as JWE before the CLI sends them to the local Express backend. The backend decrypts them in memory and Playwright fills the corresponding portal fields. If the seven-minute window expires before use, the interactive runner asks for the details again. Card values are cleared from the in-memory input object after the simulator authorization transition reaches Order Summary. For EZ-Enroll Yes, use one of the exact simulator card numbers `4242424242424242` or `4111111111111111`; other numbers are rejected before the API call.

`npm start` runs the same scenario selector.

## API endpoints

Start the persistent local API:

```powershell
npm run api
```

- `GET /health` — health status.
- `GET /api/crypto/public-key` — public RSA key and key ID; the private key is never returned.
- `POST /api/scenarios/run` — legacy synchronous authenticated scenario submission with `order` plus `sensitiveJwe`; returns 409 if the worker is occupied.
- `POST /api/orders` — legacy synchronous non-sensitive endpoint for injected/test runners; returns 409 if the worker is occupied.
- `POST /api/jobs` — authenticated asynchronous submission with `order` plus `sensitiveJwe`; returns HTTP 202 and a `jobId`. New jobs wait in a single-worker queue.
- `GET /api/jobs` — list recent sanitized job history.
- `GET /api/jobs/:jobId` — retrieve a job's state, timestamps, outcome, and safe summary.
- `POST /api/jobs/:jobId/cancel` — cancel a queued job; a running browser workflow is not interrupted or replayed.

The scenario runner starts a loopback-only Express instance for its own run, so it does not require a second terminal. For the persistent API, set a strong random `API_TOKEN` in `.env` before `npm run api`; integrations must implement the same JWE client flow. The interactive seven-minute refresh prompt is provided by `npm run scenario`; a separate API client must handle an expiry response and submit a newly encrypted JWE. Job metadata and sanitized summaries are stored in `.data/jobs.json`; sensitive scenario inputs and decrypted identity/payment values are never persisted. Pending jobs are not resumed after a process restart because their sensitive input is intentionally memory-only; any previously queued/running entries are marked interrupted in history. The queue runs one browser job at a time and accepts up to 100 waiting jobs by default.

## Scenario data

Scenario JSON files live in `test-data/scenarios/`. They must not contain `identity`, `payment`, SSN, DOB, card number, expiry, or CVV values. Those are requested only at runtime and encrypted as JWE. Non-sensitive payment preferences such as `paymentOptions.cardType` and `paymentOptions.billingAddressSameAsService` may be scenario-driven. The simulator's Submit Order transition remains locked unless an isolated demo scenario explicitly sets `execution.submitDemoOrder: true` and the local `.env` has `ALLOW_DEMO_ORDER_SUBMISSION=true`; this only reaches the simulator's Order Summary and does not submit a real order.

## Tests

Execution reports use unique run IDs, atomic file writes, private file permissions, step timing, and distinct Order Summary / Place Order / final-submission flags. Full page HTML and control dumps are not printed. Rejected encrypted-input requests write sanitized failure reports; raw validation text, SSN, DOB, card details, and credentials are not written to reports. Browser launch, action, navigation, and total-run timeouts are configurable in `.env`. Headed demo runs keep Chrome open on the final page for inspection. Set `CLOSE_BROWSER_AFTER_RUN=true` to restore automatic browser cleanup. The API handles SIGINT/SIGTERM by stopping new requests, cancelling queued jobs, and waiting for the active browser workflow to clean up before shutdown.

Run all automated tests:

```powershell
npm test
```

Run the standalone JWE round-trip and tamper test:

```powershell
npm run test:jwe
```

Run the dependency-free job queue / history smoke test:

```powershell
npm run test:jobs
```

Run the sensitive-input validation checks:

```powershell
npm run test:sensitive
```

Check syntax for an individual file:

```powershell
node --check src/main.js
```

Automated tests cover JWE round-trip and tamper detection, seven-minute expiry, backend public-key publication and JWE decryption, scenario mapping, synthetic card entry, card-type and billing selection, final authorization, Order Summary safe-stop reporting, API validation, navigation, installation selection, recovery, single-worker job execution, queued cancellation, and persistent job history. These tests do not replace a live run against the demo portal.

## Async job progress over WebSocket

The API starts automation through the existing authenticated `POST /api/jobs` endpoint. The response keeps its existing fields and adds a random job-scoped `subscriptionTicket`:

```json
{
  "jobId": "<uuid>",
  "status": "queued",
  "statusUrl": "/api/jobs/<uuid>",
  "subscriptionTicket": "<opaque-ticket>",
  "message": "Automation job accepted and queued."
}
```

Connect to `ws://<host>:<API_PORT>/ws?jobId=<uuid>&ticket=<subscriptionTicket>` (use `wss://` behind TLS). The ticket is a bearer credential scoped to that single job, so treat it as secret. The shared API token is still required for REST calls and is never put in the WebSocket URL. A job ID without its ticket is unauthorized. The WebSocket is monitoring-only; incoming client messages close the connection.

Backend clients can also send the existing API Bearer token in the upgrade headers; the scoped ticket is still required:

```js
const socket = new WebSocket(wsUrl, {
  headers: { Authorization: `Bearer ${apiToken}` }
});
```

The local browser demo uses the scoped ticket without the API token because browser WebSockets cannot set custom headers.

Each subscriber receives the in-memory event history in sequence order, followed by new events. Reconnecting with the same job ID and ticket replays the full history; clients can deduplicate by `(jobId, sequence)`. A terminal `job.completed`, `job.failed`, or queued `job.cancelled` event is sent before the subscription closes. Automation uses the existing single-worker queue and continues when no client is connected.

Progress reports 10 milestones based on the existing orchestration: Portal Login, Basic Information, Address Validation, Customer Qualification, Recommendations, Plan Selection, Checkout, Product Customization, Account Holder Qualification, and Installation/Payment through the existing Order Summary stopping point. Percentages represent completed milestones. Additive `job.activity` events report verified internal actions; they carry the current completed milestone count and percentage but never advance them. Activities include a stable `activityId`, parent `stage`, `activityStatus` (`started`, `completed`, or `failed`), and a predefined sanitized message. For example:

```json
{
  "event": "job.activity",
  "jobId": "<uuid>",
  "sequence": 14,
  "stage": "plan_selection",
  "activityId": "requested_plan_verified",
  "activityStatus": "completed",
  "completedSteps": 5,
  "totalSteps": 10,
  "progress": 50,
  "message": "Requested plan verified: ProviderXX, 300 Mbps, term 5.0, $40.00/month, $0.00 installation.",
  "timestamp": "<ISO timestamp>"
}
```

Consumers group `job.activity` by `stage` and deduplicate with `(jobId, sequence)`. Only `job.progress` changes the milestone count/percentage. Failed terminal events retain the last completed progress and add `failedStage`, `failedStep`, `failureCategory`, `lastCompletedStage`, and a sanitized `message`; the existing `failureCode` remains available. For example, a credit-check restriction can report its detected past-due balance message, while an unknown reason falls back to the failed step and category. Payloads, credentials, JWE values, identity/payment details, raw exceptions, and page HTML are excluded. Completion reports the actual `finalOrderSubmitted` result; the normal Order Summary safe stop reports `false`.

Start the local API with `npm run api` (set `API_PORT`, `API_TOKEN`, and the existing portal/JWE configuration as required), then open `http://localhost:<API_PORT>/demo`. The unified page offers all seven scenarios, loads regular order data from the server, collects the scenario-specific sensitive fields at runtime, encrypts them in the browser with the existing JWE format, and starts monitoring automatically. The page never receives the API token and keeps the job ID and ticket only in memory. Start is disabled while initiation or a job is active; after a terminal event, another job can be started. Unexpected disconnects retry with bounded backoff; manual disconnect stops retries until Reconnect is selected.

For an external backend integration, retrieve the public key, encrypt the scenario-specific sensitive payload using the existing compact JWE contract, then submit the unchanged job body. Keep `API_TOKEN` only in the trusted integration backend:

```js
const WebSocket = require('ws');
const { encryptJwe } = require('./src/encryption');
const key = await fetch(`${baseUrl}/api/crypto/public-key`).then(r => r.json());
const sensitiveJwe = encryptJwe(sensitivePayload, key.publicKey, key.kid);
const response = await fetch(`${baseUrl}/api/jobs`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ order, sensitiveJwe })
});
if (response.status !== 202) throw new Error('Job was not accepted');
const { jobId, subscriptionTicket } = await response.json();
const socket = new WebSocket(`${wsBase}/ws?jobId=${encodeURIComponent(jobId)}&ticket=${encodeURIComponent(subscriptionTicket)}`, {
  headers: { Authorization: `Bearer ${apiToken}` }
});
socket.on('message', raw => {
  const event = JSON.parse(raw);
  // Deduplicate replay/live events by `${event.jobId}:${event.sequence}`.
  if (event.event === 'job.activity') {
    // Group event.message under event.stage; do not advance overall progress.
  }
  if (event.event === 'job.progress') console.log(event.progress, event.stage);
  if (event.event === 'job.failed') {
    console.error(event.failedStage, event.failedStep, event.failureCategory, event.message);
  }
  if (['job.completed', 'job.failed', 'job.cancelled'].includes(event.event)) socket.close();
});
// On an unexpected close during an active job, reconnect with the same jobId
// and ticket; replay is expected, so retain the sequence deduplication set.
```

Use `encryptJwe` from `src/encryption.js` in a trusted Node.js integration, or an equivalent browser-compatible implementation when encryption happens in an external browser. Do not send plaintext sensitive fields to this API, expose the API token to browser code, or log the ticket. The demo's `/demo-api/jobs` adapter is loopback-only and same-origin protected; it forwards only `{ order, sensitiveJwe }` with the server-side token and does not decrypt the payload.

The WebSocket event history and subscription tickets are held in memory until process restart. This intentionally retains all job events for the server lifetime; memory use grows with the number of jobs and their events. The history is not written to disk. Keep the API behind a trusted local/private network until deployed with TLS and appropriate network controls; use `wss://` when TLS terminates at the application or its reverse proxy.

Run focused activity, transport, JWE/API, and unified-client tests with `npx playwright test tests/activity.test.js tests/jwe-api.test.js tests/websocket-progress.test.js tests/demo-adapter.test.js tests/websocket-demo.test.js`; run the complete regression suite with `npx playwright test`.

## Data handling

- Use synthetic demo identity and payment values only.
- Never commit `.env`, `.local-keys/`, screenshots containing customer data, or generated execution reports containing personal data.
- Do not print SSN, DOB, card number, expiry, or CVV to logs.
- The local backend decrypts values only for the duration needed by the automation and does not persist the plaintext.
- JWE expiry is checked by the backend and again before sensitive fields are used.
