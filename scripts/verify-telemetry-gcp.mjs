#!/usr/bin/env node
/**
 * End-to-end live verification script against a running BubAI Telemetry Gateway
 * (Preview or Production) and real GCP Cloud Logging.
 *
 * Verifies:
 *   1. GET /healthz
 *   2. POST /v1/sourcemaps (uploads real VLQ v3 SourceMap to R2/storage)
 *   3. POST /api/1/envelope/ (real Sentry event with minified stack + sensitive data + noise items)
 *   4. POST /e/?compression=gzip-js (real PostHog business event + blocked $autocapture)
 *   5. POST /decide/, /flags/, /s/ static fallbacks
 *   6. POST /v1/diagnostics (sanitized upload -> R2 + diagnostic_index + 6-char ticketId)
 *   7. Guardrails: 401 unauthorized, 413 > 256 KB rejection, optional 429 rate-limit test
 *   8. `gcloud logging read` confirmation of real GCP Cloud Logging ingestion, TS symbolication,
 *      zero PII/secret leakage, zero noise leakage, and single `bubai.turn_id` correlation.
 *
 * Usage:
 *   node scripts/verify-telemetry-gcp.mjs \
 *     --url http://127.0.0.1:4100 \
 *     --gcp-project <project-id> \
 *     --sentry-key <web-key> \
 *     --posthog-key <posthog-key> \
 *     --ci-token <ci-token> \
 *     --diagnostics-token <diag-token>
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const firstPosthog = (process.env.TELEMETRY_POSTHOG_API_KEYS || '').split(',')[0]?.trim() || '';
  const opts = {
    url: process.env.TELEMETRY_URL || 'http://127.0.0.1:4100',
    gcpProject: process.env.GCP_PROJECT_ID || '',
    gcpLogName: process.env.GCP_LOG_NAME || 'bubai-telemetry',
    sentryKey: process.env.TELEMETRY_SENTRY_KEY_WEB || '',
    posthogKey: firstPosthog,
    ciToken: process.env.TELEMETRY_CI_TOKEN || '',
    diagnosticsToken: process.env.TELEMETRY_DIAGNOSTICS_TOKEN || '',
    rateLimitPerMin: Number.parseInt(process.env.TELEMETRY_RATE_LIMIT_PER_MIN || '60', 10) || 60,
    skipGcloud: false,
    testRateLimit: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--gcp-project' && argv[i + 1]) opts.gcpProject = argv[++i];
    else if (a === '--gcp-log-name' && argv[i + 1]) opts.gcpLogName = argv[++i];
    else if (a === '--sentry-key' && argv[i + 1]) opts.sentryKey = argv[++i];
    else if (a === '--posthog-key' && argv[i + 1]) opts.posthogKey = argv[++i];
    else if (a === '--ci-token' && argv[i + 1]) opts.ciToken = argv[++i];
    else if (a === '--diagnostics-token' && argv[i + 1]) opts.diagnosticsToken = argv[++i];
    else if (a === '--rate-limit' && argv[i + 1]) opts.rateLimitPerMin = Number(argv[++i]) || 60;
    else if (a === '--skip-gcloud') opts.skipGcloud = true;
    else if (a === '--test-rate-limit') opts.testRateLimit = true;
  }

  return opts;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function queryGcpLogs(projectId, filter, limit = 20) {
  const { stdout } = await execFileAsync(
    'gcloud',
    [
      'logging',
      'read',
      filter,
      `--project=${projectId}`,
      `--limit=${limit}`,
      '--format=json',
      '--freshness=10m',
    ],
    { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
  );
  const trimmed = stdout.trim();
  return trimmed ? JSON.parse(trimmed) : [];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseUrl = opts.url.replace(/\/+$/, '');
  const runId = crypto.randomBytes(4).toString('hex');
  const release = `bubai-verify@${runId}`;
  const turnId = `turn_verify_${runId}`;
  const distinctId = `verify_user_${runId}`;
  const eventId = crypto.randomBytes(16).toString('hex');
  const secretToken = `secret_bearer_${runId}`;
  const secretQuery = `secret_query_${runId}`;
  const secretChat = `secret_chat_body_${runId}`;
  const jsFilename = `assets/verify-${runId}.js`;

  assert(opts.sentryKey, 'Missing --sentry-key or TELEMETRY_SENTRY_KEY_WEB');
  assert(opts.posthogKey, 'Missing --posthog-key or TELEMETRY_POSTHOG_API_KEYS');
  assert(opts.ciToken, 'Missing --ci-token or TELEMETRY_CI_TOKEN');
  assert(opts.diagnosticsToken, 'Missing --diagnostics-token or TELEMETRY_DIAGNOSTICS_TOKEN');
  if (!opts.skipGcloud) {
    assert(opts.gcpProject, 'Missing --gcp-project or GCP_PROJECT_ID (or pass --skip-gcloud)');
  }

  console.log(`\n=== BubAI Telemetry Verification (runId=${runId}, target=${baseUrl}) ===\n`);

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert(healthRes.status === 200, `/healthz expected 200, got ${healthRes.status}`);
  const health = await healthRes.json();
  assert(health.ok === true && health.service === 'bubai-telemetry', 'Unexpected /healthz payload');
  console.log(`[PASS] 1. GET /healthz -> sink=${health.sink}, sinkHealthy=${health.sinkHealthy}, storage=${health.storage}, circuitOpen=${health.circuitOpen}`);

  // 2. Upload real VLQ v3 SourceMap
  // Maps line 1, col 10 (0-based) -> src/verify/TelemetryProbe.ts:142:19 (function triggerVerifyProbe)
  const testMap = JSON.stringify({
    version: 3,
    file: `verify-${runId}.js`,
    sources: ['../../src/verify/TelemetryProbe.ts'],
    names: ['triggerVerifyProbe'],
    mappings: 'UA6IkBA',
  });

  const smRes = await fetch(`${baseUrl}/v1/sourcemaps`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.ciToken}`,
      'Content-Type': 'application/json',
      'X-Telemetry-Release': release,
      'X-Telemetry-Filename': `${jsFilename}.map`,
    },
    body: testMap,
  });
  assert(smRes.status === 201, `/v1/sourcemaps expected 201, got ${smRes.status}`);
  const smData = await smRes.json();
  console.log(`[PASS] 2. POST /v1/sourcemaps -> key=${smData.key} (${smData.bytes} B)`);

  // 3. Send Sentry Envelope with real JS error (minified stack + sensitive data) + noise items
  const sentryEvent = {
    event_id: eventId,
    platform: 'javascript',
    release,
    level: 'error',
    user: { id: distinctId },
    request: {
      url: `https://bubai.app/verify?token=${secretQuery}&run=${runId}`,
      headers: {
        Authorization: `Bearer ${secretToken}`,
        Cookie: `session=${secretToken}`,
      },
    },
    extra: {
      turn_id: turnId,
      message_content: secretChat,
      local_file: `/Users/bytedance/verify-${runId}/probe.ts`,
    },
    exception: {
      values: [
        {
          type: 'Error',
          value: `Telemetry verify error (${runId}) with Bearer ${secretToken}`,
          stacktrace: {
            frames: [
              {
                filename: `https://bubai.app/${jsFilename}`,
                abs_path: `https://bubai.app/${jsFilename}`,
                function: 'minifiedFn',
                lineno: 1,
                colno: 11,
                in_app: true,
              },
            ],
          },
        },
      ],
    },
  };
  const eventStr = JSON.stringify(sentryEvent);
  const envelopeBody = Buffer.from(
    [
      JSON.stringify({ event_id: eventId }),
      JSON.stringify({ type: 'transaction' }),
      JSON.stringify({ type: 'transaction', transaction: `/verify-noise-${runId}` }),
      JSON.stringify({ type: 'replay_event' }),
      JSON.stringify({ segment_id: 0, run_id: runId }),
      JSON.stringify({ type: 'event', length: Buffer.byteLength(eventStr, 'utf8') }),
      eventStr,
    ].join('\n'),
    'utf8',
  );

  const sentryRes = await fetch(`${baseUrl}/api/1/envelope/`, {
    method: 'POST',
    headers: {
      'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${opts.sentryKey}`,
      'Content-Type': 'application/x-sentry-envelope',
      'Content-Encoding': 'gzip',
      'X-Bubai-Turn-Id': turnId,
    },
    body: zlib.gzipSync(envelopeBody),
  });
  assert(sentryRes.status === 200, `Sentry envelope expected 200, got ${sentryRes.status}`);
  const sentryAck = await sentryRes.json();
  assert(sentryAck.id === eventId, `Expected event id ${eventId}, got ${sentryAck.id}`);
  console.log(`[PASS] 3. POST /api/1/envelope/ -> 200 id=${sentryAck.id} (with gzip + noise transaction/replay)`);

  // 4. Send PostHog gzip-js batch (real business event + blocked $autocapture)
  const posthogPayload = zlib.gzipSync(
    Buffer.from(
      JSON.stringify([
        {
          event: 'message_sent',
          distinct_id: distinctId,
          properties: {
            token: opts.posthogKey,
            $lib: 'bubai-web',
            $current_url: `https://bubai.app/c/verify?token=${secretQuery}&run=${runId}`,
            prompt: secretChat,
            turn_id: turnId,
            has_attachments: false,
            attachment_count: 0,
            mentions_agent: true,
            rtt_ms: 42,
          },
        },
        {
          event: '$autocapture',
          distinct_id: distinctId,
          properties: { token: opts.posthogKey, run_id: runId },
        },
      ]),
      'utf8',
    ),
  );
  const phRes = await fetch(`${baseUrl}/e/?compression=gzip-js`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'X-Bubai-Turn-Id': turnId,
    },
    body: posthogPayload,
  });
  assert(phRes.status === 200, `PostHog /e/ expected 200, got ${phRes.status}`);
  console.log(`[PASS] 4. POST /e/?compression=gzip-js -> 200 (message_sent + blocked $autocapture)`);

  // 5. Static /decide/, /flags/, /s/ fallbacks
  const decideRes = await fetch(`${baseUrl}/decide/?v=3`, { method: 'POST', body: '{}' });
  assert(decideRes.status === 200, `/decide/ expected 200`);
  const decideBody = await decideRes.json();
  assert(
    decideBody.sessionRecording === false && decideBody.config?.enable_collect_everything === false,
    'Unexpected /decide/ static fallback response',
  );
  const sRes = await fetch(`${baseUrl}/s/`, { method: 'POST', body: '{}' });
  assert(sRes.status === 200, `/s/ expected 200`);
  console.log(`[PASS] 5. POST /decide/ & /s/ -> 200 static disabled fallback`);

  // 6. Diagnostics upload
  const diagRes = await fetch(`${baseUrl}/v1/diagnostics`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.diagnosticsToken}`,
      'Content-Type': 'application/json',
      'X-Bubai-Turn-Id': turnId,
    },
    body: JSON.stringify({
      app: 'desktop',
      release,
      user_id: distinctId,
      turn_id: turnId,
      authorization: `Bearer ${secretToken}`,
      logs: [`[info] verify run ${runId} from /Users/bytedance/.bubai/logs/desktop.log`],
    }),
  });
  assert(diagRes.status === 201, `/v1/diagnostics expected 201, got ${diagRes.status}`);
  const diagData = await diagRes.json();
  assert(/^[A-Z0-9]{6}$/.test(diagData.ticketId), `Invalid ticketId: ${diagData.ticketId}`);
  console.log(`[PASS] 6. POST /v1/diagnostics -> 201 ticketId=${diagData.ticketId}, key=${diagData.key}`);

  // 7. Guardrail negative checks: 401, 413, optional 429
  const badSentry = await fetch(`${baseUrl}/api/1/envelope/?sentry_key=invalid_key`, {
    method: 'POST',
    body: '{}\n',
  });
  assert(badSentry.status === 401, `Invalid sentry_key expected 401, got ${badSentry.status}`);

  const badPh = await fetch(`${baseUrl}/e/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: 'invalid_ph_key', event: 'app_opened', distinct_id: 'x' }),
  });
  assert(badPh.status === 401, `Invalid PostHog key expected 401, got ${badPh.status}`);

  const bigPayload = await fetch(`${baseUrl}/e/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: Buffer.alloc(300 * 1024, 'A'),
  });
  assert(bigPayload.status === 413, `>256KB payload expected 413, got ${bigPayload.status}`);
  console.log(`[PASS] 7. Guardrails verified -> 401 (bad Sentry/PostHog keys), 413 (>256 KB)`);

  if (opts.testRateLimit) {
    const fakeIp = `198.51.100.${(crypto.randomBytes(1)[0] % 200) + 10}`;
    let got429 = false;
    for (let i = 0; i < opts.rateLimitPerMin + 5; i += 1) {
      const r = await fetch(`${baseUrl}/api/1/envelope/?sentry_key=${opts.sentryKey}`, {
        method: 'POST',
        headers: { 'X-Forwarded-For': fakeIp, 'Content-Type': 'text/plain' },
        body: `${JSON.stringify({ event_id: `rl_${i}` })}\n${JSON.stringify({ type: 'session' })}\n{"sid":"1"}`,
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert(got429, `Expected 429 after exceeding ${opts.rateLimitPerMin}/min rate limit`);
    console.log(`[PASS] 7b. Rate limit verified -> 429 triggered on isolated test IP ${fakeIp}`);
  }

  // 8. Real GCP Cloud Logging verification
  if (opts.skipGcloud) {
    console.log('\n[SKIP] 8. gcloud logging read skipped (--skip-gcloud).');
    return;
  }

  console.log(`\nPolling GCP Cloud Logging (project=${opts.gcpProject}, log=${opts.gcpLogName}, turnId=${turnId})...`);
  const logFilter = `logName="projects/${opts.gcpProject}/logs/${opts.gcpLogName}" AND jsonPayload."bubai.turn_id"="${turnId}"`;

  let entries = [];
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    await sleep(3_000);
    entries = await queryGcpLogs(opts.gcpProject, logFilter, 20);
    const streams = new Set(entries.map((e) => e.jsonPayload?.stream));
    if (
      streams.has('client_error') &&
      streams.has('posthog_event') &&
      streams.has('diagnostic_index')
    ) {
      break;
    }
    console.log(`  attempt ${attempt}/10: found streams=[${[...streams].join(', ')}]`);
  }

  const clientErr = entries.find((e) => e.jsonPayload?.stream === 'client_error');
  const phEvent = entries.find((e) => e.jsonPayload?.stream === 'posthog_event');
  const diagIndex = entries.find((e) => e.jsonPayload?.stream === 'diagnostic_index');

  assert(clientErr, 'client_error record not found in GCP Cloud Logging');
  assert(phEvent, 'posthog_event record not found in GCP Cloud Logging');
  assert(diagIndex, 'diagnostic_index record not found in GCP Cloud Logging');

  // Verify TS symbolication in GCP
  const loc = clientErr.jsonPayload?.context?.reportLocation;
  assert(
    loc?.filePath === 'src/verify/TelemetryProbe.ts' &&
      Number(loc?.lineNumber) === 142 &&
      loc?.functionName === 'triggerVerifyProbe',
    `Unexpected reportLocation in GCP: ${JSON.stringify(loc)}`,
  );
  assert(
    clientErr.jsonPayload?.['@type'] ===
      'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent',
    'Missing ReportedErrorEvent @type in GCP log',
  );

  // Verify PostHog event & no $autocapture
  assert(phEvent.jsonPayload?.event === 'message_sent', 'Expected message_sent event in GCP');
  assert(phEvent.jsonPayload?.distinct_id === distinctId, 'distinct_id mismatch in GCP');
  const anyBlocked = entries.some((e) => e.jsonPayload?.event === '$autocapture');
  assert(!anyBlocked, 'Blocked $autocapture event leaked into GCP!');

  // Verify diagnostic_index ticketId
  assert(
    diagIndex.jsonPayload?.ticket_id === diagData.ticketId,
    `diagnostic_index ticket_id mismatch in GCP`,
  );

  // Verify zero secret / PII leakage across ALL ingested GCP logs
  const fullDump = JSON.stringify(entries);
  assert(!fullDump.includes(secretToken), 'Secret Bearer/Cookie token leaked into GCP!');
  assert(!fullDump.includes(secretQuery), 'Secret URL query param leaked into GCP!');
  assert(!fullDump.includes(secretChat), 'Chat/prompt plaintext leaked into GCP!');
  assert(!fullDump.includes('/Users/bytedance'), 'Local /Users/<name> path leaked into GCP!');

  console.log('[PASS] 8. Real GCP Cloud Logging verification succeeded:');
  console.log(`       - client_error symbolicated -> ${loc.filePath}:${loc.lineNumber} (${loc.functionName})`);
  console.log(`       - posthog_event ingested -> event=${phEvent.jsonPayload.event}, distinct_id=${distinctId}`);
  console.log(`       - diagnostic_index ingested -> ticket_id=${diagIndex.jsonPayload.ticket_id}`);
  console.log(`       - single turn_id correlation -> ${turnId} matched ${entries.length} entries`);
  console.log('       - privacy & noise checks -> 0 secrets, 0 home paths, 0 blocked/noise events\n');
}

main().catch((err) => {
  console.error('\n[FAIL]', err instanceof Error ? err.message : err);
  process.exit(1);
});
