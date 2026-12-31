import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnLimiter } from '../../packages/bot-adapters/src/core/process/index';
import { startDirectBridge } from '../../packages/bot-adapters/src/runtimes/cli/provider';
import { BubaiClient, type Message } from '../../packages/chat-client/src';
import { auditConfigDir } from '../../scripts/ops-sync-team.mjs';
import {
  auditSanitizedMidturnVerificationFixture,
  SANITIZED_ACP_TRANSIENT_503_BANNER,
  SANITIZED_ACP_UNAUTH_BANNER,
  SANITIZED_ACP_VERIFICATION_BANNER,
  SANITIZED_BROWSER_QA_BOT_EXTERNAL_ID,
  SANITIZED_BROWSER_QA_BOT_NAME,
  SANITIZED_BROWSER_QA_FALLBACK_REPLY,
  SANITIZED_BROWSER_QA_PROMPT,
  SANITIZED_CHANNEL_NAME,
  SANITIZED_CODEX_QUOTA_ERROR,
  SANITIZED_COLD_TRANSIENT_PROMPT,
  SANITIZED_COLD_TRANSIENT_RECOVERED_REPLY,
  SANITIZED_COOLDOWN_SIBLING_PROMPT,
  SANITIZED_FALLBACK_MODEL,
  SANITIZED_FALLBACK_REPLY_COOLDOWN,
  SANITIZED_FALLBACK_REPLY_GEO,
  SANITIZED_GEO_RESTRICTED_ERROR,
  SANITIZED_GEO_RESTRICTED_PROMPT,
  SANITIZED_LEAD_BOT_EXTERNAL_ID,
  SANITIZED_LEAD_BOT_NAME,
  SANITIZED_MANUAL_RETRY_PROMPT,
  SANITIZED_MANUAL_RETRY_RECOVERY_REPLY,
  SANITIZED_MIDTURN_FALLBACK_GUARD_PROMPT,
  SANITIZED_MIDTURN_INCIDENT_PROFILE,
  SANITIZED_MIDTURN_TASK_PROMPT,
  SANITIZED_MIDTURN_TOOL_STEPS,
  SANITIZED_MIDTURN_TRANSIENT_PROMPT,
  SANITIZED_MIDTURN_WRITE_STEPS,
  SANITIZED_SCOPE_UNAUTH_PROMPT,
  SANITIZED_SIBLING_BOT_EXTERNAL_ID,
  SANITIZED_SIBLING_BOT_NAME,
} from '../fixtures/sanitized-midturn-verification-incident';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const FIXTURE_FILE = path.resolve(
  import.meta.dir,
  '../fixtures/sanitized-midturn-verification-incident.ts',
);

const OUTER_BUBAI_TURN_ENV_KEYS = [
  'BUBAI_ACTIVE_WORKDIR',
  'BUBAI_BOT_ID',
  'BUBAI_BOT_TOKEN',
  'BUBAI_CHANNEL_ID',
  'BUBAI_CONFIG_DIR',
  'BUBAI_DELEGATE_DEPTH',
  'BUBAI_INPUT_FILES',
  'BUBAI_IPC_SOCKET',
  'BUBAI_OUTPUT_DIR',
  'BUBAI_POST_TOKEN',
  'BUBAI_THREAD_ID',
  'BUBAI_TOKEN',
  'BUBAI_TURN_CONTEXT_FILE',
  'BUBAI_TURN_ID',
  'BUBAI_URL',
] as const;

function buildHermeticEnv(overrides: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) base[k] = v;
  }
  for (const key of OUTER_BUBAI_TURN_ENV_KEYS) {
    delete base[key];
  }
  return { ...base, ...overrides };
}

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  label: string,
  timeout = 30_000,
  pollMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(pollMs);
  }
  throw new Error('Timed out waiting for: ' + label);
}

interface CliTraceEntry {
  cli: 'agy-acp' | 'codex' | 'codex-app';
  pid: number;
  event: string;
  marker?: string;
  attempt?: number;
}

function readTraceEntries(logFile: string): CliTraceEntry[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CliTraceEntry);
}

function readServerFinishedLogs(serverLogPath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(serverLogPath)) return [];
  const lines = fs.readFileSync(serverLogPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const out: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    if (!line.includes('agent_turn_finished')) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.event === 'agent_turn_finished') out.push(parsed);
    } catch {
      // ignore non-JSON boot lines
    }
  }
  return out;
}

describe('Mid-turn Verification Required & unified error resilience replay E2E', () => {
  test('fixture passes zero-leak sanitization audit and catches injected leak counterexamples', () => {
    const source = fs.readFileSync(FIXTURE_FILE, 'utf8');
    expect(auditSanitizedMidturnVerificationFixture(source)).toEqual([]);

    expect(SANITIZED_MIDTURN_INCIDENT_PROFILE.observedSuccessfulModelStepsBefore403).toBe(14);
    expect(SANITIZED_MIDTURN_INCIDENT_PROFILE.observedConcurrentSharedOauthWorkers).toBe(3);
    expect(SANITIZED_MIDTURN_TOOL_STEPS).toHaveLength(3);
    expect(SANITIZED_MIDTURN_WRITE_STEPS).toHaveLength(2);

    const probeLeakText = [
      'https://bub' + 'ai.app/channel/4f7cdc5f-9cc3-4282-bf2e-11d17d79652d',
      'https://daily-cloudcode-pa.' + 'googleapis.com/v1internal:streamGenerateContent',
      'direct-antigravity-' + '99077683-1717-44ee-837a-7990e6c10216',
      'acp-server-' + '20261231_154435-82510.log',
      '~/' + '.bubai/bridge.log',
      '~/' + '.gemini/antigravity-cli/log',
      '/Users/' + 'alice/Projects/secret-workspace',
      'engineer@' + 'gmail.com',
      'http://10.' + '37.112.91:4000',
      'https://corp.' + 'feishuapp.com/open',
    ].join('\n');
    const findings = auditSanitizedMidturnVerificationFixture(probeLeakText);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has('prod_origin_url')).toBe(true);
    expect(rules.has('google_cloudcode_host')).toBe(true);
    expect(rules.has('real_uuid_v4')).toBe(true);
    expect(rules.has('direct_prod_agent_uuid')).toBe(true);
    expect(rules.has('acp_server_timestamped_log')).toBe(true);
    expect(rules.has('real_local_state_dir')).toBe(true);
    expect(rules.has('real_user_home_path')).toBe(true);
    expect(rules.has('non_example_email')).toBe(true);
    expect(rules.has('private_rfc1918_10_ip')).toBe(true);
    expect(rules.has('internal_corp_domain')).toBe(true);
  });

  test(
    'replays mid-turn Verification Required (no-fallback & fallback-guarded), shared auth-pool cooldown failover, manual retry escape hatch, cold transient retry, scope/mid-turn no-retry guards, geo failover, codex-app browser capability-gap notice, server/bridge structured telemetry, and 24h ops-sync-team digest',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-midturn-verify-e2e-'));
      const workDir = path.join(dir, 'demo-workspace');
      fs.mkdirSync(workDir, { recursive: true });

      const traceFile = path.join(dir, 'cli-trace.jsonl');
      const transientCountFile = path.join(dir, 'transient-attempts.txt');
      const fakeAgyBin = path.join(dir, 'fake-agy-acp');
      const fakeCodexBin = path.join(dir, 'fake-codex');
      const fakeCodexAppBin = path.join(dir, 'fake-codex-app');

      // 1. Protocol-faithful Antigravity ACP (`agy acp --stdio`) fake binary
      const fakeAgyScript = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');

const traceFile = ${JSON.stringify(traceFile)};
const transientCountFile = ${JSON.stringify(transientCountFile)};
const MIDTURN_STEPS = ${JSON.stringify(SANITIZED_MIDTURN_TOOL_STEPS)};
const WRITE_STEPS = ${JSON.stringify(SANITIZED_MIDTURN_WRITE_STEPS)};
const VERIFY_BANNER = ${JSON.stringify(SANITIZED_ACP_VERIFICATION_BANNER)};
const UNAUTH_BANNER = ${JSON.stringify(SANITIZED_ACP_UNAUTH_BANNER)};
const TRANSIENT_BANNER = ${JSON.stringify(SANITIZED_ACP_TRANSIENT_503_BANNER)};
const GEO_ERROR = ${JSON.stringify(SANITIZED_GEO_RESTRICTED_ERROR)};
const MANUAL_RETRY_REPLY = ${JSON.stringify(SANITIZED_MANUAL_RETRY_RECOVERY_REPLY)};
const TRANSIENT_OK_REPLY = ${JSON.stringify(SANITIZED_COLD_TRANSIENT_RECOVERED_REPLY)};
const BROWSER_FALLBACK_REPLY = ${JSON.stringify(SANITIZED_BROWSER_QA_FALLBACK_REPLY)};

const log = (obj) => fs.appendFileSync(traceFile, JSON.stringify({ cli: 'agy-acp', pid: process.pid, ...obj }) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

let sidSeq = 0;

function emitSteps(sessionId, steps) {
  for (const step of steps) {
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: step.toolCallId,
          kind: step.kind,
          title: step.title,
          detail: step.detail,
          status: 'running',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: step.toolCallId,
          kind: step.kind,
          title: step.title,
          detail: step.detail,
          status: 'completed',
        },
      },
    });
  }
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === 'session/close') {
    log({ event: 'session_close' });
    return;
  }
  if (msg.method === 'session/cancel') {
    log({ event: 'session_cancel' });
    return;
  }
  if (msg.method === 'initialize') {
    return send({
      id: msg.id,
      result: { protocolVersion: 1, serverInfo: { name: 'fake-agy-acp' } },
    });
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    sidSeq += 1;
    const sessionId = msg.params?.sessionId || ('acp-sess-' + process.pid + '-' + sidSeq);
    return send({
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          { id: 'mode', options: [{ value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }] },
        ],
      },
    });
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
    return send({ id: msg.id, result: {} });
  }
  if (msg.method !== 'session/prompt') return;

  const sessionId = msg.params.sessionId;
  const fullText = (msg.params?.prompt || []).map((p) => p.text || '').join('');
  const latestText = fullText.split('</quoted_channel_history>').pop() || fullText;

  // Phase 1: Exact mid-turn Verification Required after 3 real tool steps
  if (latestText.includes('MIDTURN_VERIFY_INCIDENT')) {
    log({ event: 'prompt', marker: 'MIDTURN_VERIFY_INCIDENT' });
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Inspecting release budget and executing diagnostic suite...' },
        },
      },
    });
    emitSteps(sessionId, MIDTURN_STEPS);
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: VERIFY_BANNER } },
        },
      });
      send({
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 12, totalTokens: 1212 } },
      });
    }, 35);
    return;
  }

  // Phase 4: Mid-turn Verification Required on fallback-configured bot after 2 write/build steps
  if (latestText.includes('MIDTURN_VERIFY_WITH_FALLBACK')) {
    log({ event: 'prompt', marker: 'MIDTURN_VERIFY_WITH_FALLBACK' });
    emitSteps(sessionId, WRITE_STEPS);
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: VERIFY_BANNER } },
        },
      });
      send({
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 900, outputTokens: 10, totalTokens: 910 } },
      });
    }, 35);
    return;
  }

  // Phase 5a: Cold-start transient 503 on attempt 1, recovers on attempt 2
  if (latestText.includes('COLD_TRANSIENT_503_ONCE')) {
    const prev = fs.existsSync(transientCountFile)
      ? Number(fs.readFileSync(transientCountFile, 'utf8').trim()) || 0
      : 0;
    const attempt = prev + 1;
    fs.writeFileSync(transientCountFile, String(attempt));
    log({ event: 'prompt', marker: 'COLD_TRANSIENT_503_ONCE', attempt });
    if (attempt === 1) {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSIENT_BANNER } },
        },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSIENT_OK_REPLY } },
      },
    });
    send({
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 320, outputTokens: 28, totalTokens: 348 } },
    });
    return;
  }

  // Phase 5b: scope_or_config error (never retries, never falls back)
  if (latestText.includes('SCOPE_NOT_LOGGED_IN')) {
    log({ event: 'prompt', marker: 'SCOPE_NOT_LOGGED_IN' });
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: UNAUTH_BANNER } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }

  // Phase 5c: mid-turn transient 503 after 1 shell tool step (never retries, never falls back)
  if (latestText.includes('MIDTURN_STREAM_IDLE_TIMEOUT')) {
    log({ event: 'prompt', marker: 'MIDTURN_STREAM_IDLE_TIMEOUT' });
    emitSteps(sessionId, [WRITE_STEPS[1]]);
    setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: TRANSIENT_BANNER } },
        },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }, 35);
    return;
  }

  // Phase 6a: Cold-start geo restriction via JSON-RPC error (triggers fallback to codex)
  if (latestText.includes('COLD_GEO_RESTRICTED')) {
    log({ event: 'prompt', marker: 'COLD_GEO_RESTRICTED' });
    send({ id: msg.id, error: { code: -32000, message: GEO_ERROR } });
    return;
  }

  // Phase 6b: Browser QA fallback target reply
  if (latestText.includes('BROWSER_QA_QUOTA_FALLBACK')) {
    log({ event: 'prompt', marker: 'BROWSER_QA_QUOTA_FALLBACK' });
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: BROWSER_FALLBACK_REPLY } },
      },
    });
    send({
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 280, outputTokens: 32, totalTokens: 312 } },
    });
    return;
  }

  // Phase 2 should never reach fake-agy-acp when cooldown is active
  if (latestText.includes('COOLDOWN_SIBLING_CHECK')) {
    log({ event: 'prompt', marker: 'UNEXPECTED_COOLDOWN_BYPASS' });
    send({ id: msg.id, error: { code: -32000, message: 'Should have been bypassed by cooldown' } });
    return;
  }

  // Phase 3 & cooldown reset: Manual retry on no-fallback Lead Bot succeeds cleanly
  log({ event: 'prompt', marker: 'MANUAL_RETRY_AFTER_VERIFY' });
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: MANUAL_RETRY_REPLY } },
    },
  });
  send({
    id: msg.id,
    result: { stopReason: 'end_turn', usage: { inputTokens: 260, outputTokens: 24, totalTokens: 284 } },
  });
});
`;
      fs.writeFileSync(fakeAgyBin, fakeAgyScript, { mode: 0o700 });

      // 2. Protocol-faithful one-shot `codex exec --json` fallback binary
      const fakeCodexScript = `#!/usr/bin/env node
const fs = require('node:fs');
const traceFile = ${JSON.stringify(traceFile)};
const REPLY_COOLDOWN = ${JSON.stringify(SANITIZED_FALLBACK_REPLY_COOLDOWN)};
const REPLY_GEO = ${JSON.stringify(SANITIZED_FALLBACK_REPLY_GEO)};

const prompt = fs.readFileSync(0, 'utf8');
const latestText = prompt.split('</quoted_channel_history>').pop() || prompt;
const marker = latestText.includes('COLD_GEO_RESTRICTED')
  ? 'COLD_GEO_RESTRICTED'
  : latestText.includes('COOLDOWN_SIBLING_CHECK')
    ? 'COOLDOWN_SIBLING_CHECK'
    : 'OTHER_FALLBACK';

fs.appendFileSync(traceFile, JSON.stringify({ cli: 'codex', pid: process.pid, event: 'exec', marker }) + '\\n');
const reply = marker === 'COLD_GEO_RESTRICTED' ? REPLY_GEO : REPLY_COOLDOWN;
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fallback-codex-thread-' + process.pid }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg-fb-1', type: 'agent_message', text: reply } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 180, output_tokens: 22 } }));
`;
      fs.writeFileSync(fakeCodexBin, fakeCodexScript, { mode: 0o700 });

      // 3. Protocol-faithful persistent `codex app-server` binary (simulates cold-start quota failure)
      const fakeCodexAppScript = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const traceFile = ${JSON.stringify(traceFile)};
const QUOTA_ERR = ${JSON.stringify(SANITIZED_CODEX_QUOTA_ERROR)};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ id: msg.id, result: { serverInfo: { name: 'fake-codex-app' } } });
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    return send({ id: msg.id, result: { threadId: msg.params?.threadId || 'codex-app-thread-1' } });
  }
  if (msg.method === 'turn/start') {
    fs.appendFileSync(
      traceFile,
      JSON.stringify({ cli: 'codex-app', pid: process.pid, event: 'turn_start', marker: 'BROWSER_QA_QUOTA_FALLBACK' }) + '\\n',
    );
    send({ id: msg.id, result: { turnId: 'codex-app-turn-1' } });
    setTimeout(() => {
      send({
        method: 'turn/failed',
        params: { turn: { id: 'codex-app-turn-1', status: 'failed', error: { message: QUOTA_ERR } } },
      });
    }, 15);
  }
});
`;
      fs.writeFileSync(fakeCodexAppBin, fakeCodexAppScript, { mode: 0o700 });

      const port = freePort();
      const serverUrl = `http://127.0.0.1:${port}`;
      const uploadDir = path.join(dir, 'uploads');
      const serverLogPath = path.join(dir, 'server.log');
      const serverEnv = buildHermeticEnv({
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATABASE_URL: '',
        DATA_DIR: dir,
        UPLOAD_DIR: uploadDir,
        BOTMUX_DISABLED: 'true',
        BUBAI_ASYNC_PUSH: '1',
        BUBAI_AUTH_REQUIRED: 'true',
        BETTER_AUTH_URL: serverUrl,
        BETTER_AUTH_SECRET: 'midturn-verification-resilience-e2e-44c',
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
        BUBAI_BOT_TOKEN: '',
        S3_BUCKET: '',
        S3_ACCESS_KEY_ID: '',
        S3_SECRET_ACCESS_KEY: '',
      });

      const serverCmd = resolveServerCommand();
      const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
        cwd: dir,
        env: serverEnv,
        stdout: Bun.file(serverLogPath),
        stderr: Bun.file(path.join(dir, 'server.stderr')),
      });

      const capturedBridgeLogLines: string[] = [];
      const capturedBridgeEvents: Array<{ event: string; fields: Record<string, unknown> }> = [];
      const origConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        if (line.includes('bridge.turn_failed') || line.includes('bridge.coalesced_followup_dropped')) {
          capturedBridgeLogLines.push(line);
        }
        origConsoleError(...args);
      };

      let bridge: Awaited<ReturnType<typeof startDirectBridge>> | undefined;
      let ws: ReturnType<BubaiClient['connectWebSocket']> | undefined;

      try {
        await until(
          () => {
            if (server.exitCode !== null) {
              throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
            }
            return fetch(serverUrl + '/healthz').then((r) => r.ok, () => false);
          },
          'server startup',
          75_000,
        );

        const signup = await registerTestUser(
          serverUrl,
          'triage-owner@example.test',
          'TriageOperator',
          'Password123!',
          () => fs.readFileSync(serverLogPath, 'utf8'),
        );
        expect(signup.status).toBe(200);
        const identity = (await signup.json()) as { token?: string; user: { id: string } };
        const token = signup.headers.get('set-auth-token') ?? identity.token;
        expect(token).toBeTruthy();
        const userId = identity.user.id;

        const authHeaders = {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          Origin: serverUrl,
        };
        const createdOrg = await fetch(serverUrl + '/api/auth/organization/create', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'Platform Triage Org', slug: 'platform-triage-org' }),
        });
        expect(createdOrg.status).toBe(200);
        const orgId = ((await createdOrg.json()) as { id: string }).id;
        const setActive = await fetch(serverUrl + '/api/auth/organization/set-active', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ organizationId: orgId }),
        });
        expect(setActive.status).toBe(200);

        const owner = new BubaiClient({ baseUrl: serverUrl, token });
        const channel = (
          await owner.createChannel({ name: SANITIZED_CHANNEL_NAME, createdByUserId: userId })
        ).channel;

        const leadReg = await owner.provisionAgent({
          externalId: SANITIZED_LEAD_BOT_EXTERNAL_ID,
          name: SANITIZED_LEAD_BOT_NAME,
          description: 'Sanitized primary lead bot without fallbackRuntime',
          channelId: channel.id,
          issueKey: true,
        });
        const siblingReg = await owner.provisionAgent({
          externalId: SANITIZED_SIBLING_BOT_EXTERNAL_ID,
          name: SANITIZED_SIBLING_BOT_NAME,
          description: 'Sanitized sibling bot with codex fallbackRuntime',
          channelId: channel.id,
          issueKey: true,
        });
        const browserQaReg = await owner.provisionAgent({
          externalId: SANITIZED_BROWSER_QA_BOT_EXTERNAL_ID,
          name: SANITIZED_BROWSER_QA_BOT_NAME,
          description: 'Sanitized browser-capable codex-app bot with antigravity fallbackRuntime',
          channelId: channel.id,
          issueKey: true,
        });
        expect(leadReg.apiKey).toBeTruthy();
        expect(siblingReg.apiKey).toBeTruthy();
        expect(browserQaReg.apiKey).toBeTruthy();

        const readyAgentIds = new Set<string>();
        bridge = await startDirectBridge(
          {
            stateDir: path.join(dir, 'bridge-state'),
            serverUrl,
            token: token!,
            limiter: new TurnLimiter(6),
            onBridgeEvent: (event, fields) => {
              capturedBridgeEvents.push({ event, fields });
            },
            onReady: (info) => {
              for (const id of info.agentIds ?? []) readyAgentIds.add(id);
            },
          },
          [
            {
              externalId: SANITIZED_LEAD_BOT_EXTERNAL_ID,
              name: SANITIZED_LEAD_BOT_NAME,
              cliId: 'antigravity',
              executable: fakeAgyBin,
              workingDir: workDir,
              permissionMode: 'full-access',
              gatewayToken: leadReg.apiKey!,
            },
            {
              externalId: SANITIZED_SIBLING_BOT_EXTERNAL_ID,
              name: SANITIZED_SIBLING_BOT_NAME,
              cliId: 'antigravity',
              executable: fakeAgyBin,
              workingDir: workDir,
              permissionMode: 'full-access',
              runtime: {
                fallbackRuntime: {
                  cliId: 'codex',
                  model: SANITIZED_FALLBACK_MODEL,
                  executable: fakeCodexBin,
                },
              },
              gatewayToken: siblingReg.apiKey!,
            },
            {
              externalId: SANITIZED_BROWSER_QA_BOT_EXTERNAL_ID,
              name: SANITIZED_BROWSER_QA_BOT_NAME,
              cliId: 'codex-app',
              executable: fakeCodexAppBin,
              workingDir: workDir,
              permissionMode: 'full-access',
              runtime: {
                fallbackRuntime: {
                  cliId: 'antigravity',
                  executable: fakeAgyBin,
                },
              },
              gatewayToken: browserQaReg.apiKey!,
            },
          ],
        );
        await until(() => readyAgentIds.size >= 3, 'all 3 direct bridge bots connected', 20_000);

        let wsOpen = false;
        ws = owner.connectWebSocket({
          userId,
          onStateChange: (s) => {
            if (s === 'open') wsOpen = true;
          },
        });
        await until(() => wsOpen, 'owner websocket open');

        const sendMentionAndWaitReply = async (
          botId: string,
          botName: string,
          promptBody: string,
          label: string,
        ): Promise<Message> => {
          const triggerId = crypto.randomUUID();
          ws!.send({
            type: 'message.send',
            payload: {
              messageId: triggerId,
              channelId: channel.id,
              senderId: userId,
              content: `@${botName} ${promptBody}`,
            },
          });
          return until(async () => {
            const { messages } = await owner.getChannelMessages(channel.id, userId);
            return messages.find(
              (m) =>
                m.senderRole === 'agent' &&
                m.senderId === botId &&
                m.card?.triggerMessageId === triggerId &&
                (m.card?.status === 'completed' || m.card?.status === 'failed'),
            );
          }, label, 25_000);
        };

        const waitServerLogForTurn = (turnId: string, label: string) =>
          until(
            () => readServerFinishedLogs(serverLogPath).find((r) => r['bubai.turn_id'] === turnId),
            label,
            10_000,
          );

        // =========================================================================
        // PHASE 1: Exact Production Incident Replay
        // No-fallback Lead Bot executes 3 tool steps, then hits ACP `\n⚠ Verification Required\n`.
        // Must preserve mid-turn diagnostic context, classify as mid_turn verification_required,
        // emit structured bridge + server logs, and trip shared `antigravity` auth-pool cooldown.
        // =========================================================================
        const phase1Reply = await sendMentionAndWaitReply(
          leadReg.agent.id,
          SANITIZED_LEAD_BOT_NAME,
          SANITIZED_MIDTURN_TASK_PROMPT,
          'phase 1 mid-turn verification failure',
        );
        expect(phase1Reply.card?.status).toBe('failed');
        expect(phase1Reply.content).toContain('Antigravity ACP error: Verification Required');
        expect(phase1Reply.content).toContain('(mid-turn after 3 tool step(s), stopReason=end_turn)');
        expect(phase1Reply.adapterMeta).toMatchObject({
          errorClass: 'account_or_quota',
          errorCode: 'verification_required',
          failurePhase: 'mid_turn',
        });

        const phase1ServerLog = await waitServerLogForTurn(
          phase1Reply.id,
          'phase 1 server agent_turn_finished log',
        );
        expect(phase1ServerLog).toMatchObject({
          status: 'failed',
          error_class: 'account_or_quota',
          error_code: 'verification_required',
          failure_phase: 'mid_turn',
        });
        expect(phase1ServerLog.used_fallback).toBeUndefined();

        const phase1BridgeLine = capturedBridgeLogLines
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .find((r) => r.event === 'bridge.turn_failed' && r.messageId === phase1Reply.id);
        expect(phase1BridgeLine).toMatchObject({
          errorClass: 'account_or_quota',
          errorCode: 'verification_required',
          failurePhase: 'mid_turn',
        });
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(0);
        expect(capturedBridgeEvents.filter((e) => e.event === 'turn_failover_triggered')).toHaveLength(0);

        // =========================================================================
        // PHASE 2: Shared Auth-Pool Cooldown Failover on Sibling Bot (Cold Start)
        // Must bypass blocked primary (0 calls to fake-agy-acp), run real fake-codex fallback,
        // prepend explicit visible fallback banner, emit `turn_failover_triggered` with
        // `cooldown_hit: true`, and log `used_fallback: true` on server.
        // =========================================================================
        const agyPromptsBeforePhase2 = readTraceEntries(traceFile).filter(
          (t) => t.cli === 'agy-acp' && t.event === 'prompt',
        ).length;

        const phase2Reply = await sendMentionAndWaitReply(
          siblingReg.agent.id,
          SANITIZED_SIBLING_BOT_NAME,
          SANITIZED_COOLDOWN_SIBLING_PROMPT,
          'phase 2 shared cooldown failover reply',
        );
        expect(phase2Reply.card?.status).toBe('completed');
        expect(phase2Reply.content.startsWith(
          `> 已从 \`antigravity\` 自动切换至备用 \`codex (${SANITIZED_FALLBACK_MODEL})\`（原因：上游账号触发验证挑战）。`,
        )).toBe(true);
        expect(phase2Reply.content).toContain(SANITIZED_FALLBACK_REPLY_COOLDOWN);
        expect(phase2Reply.adapterMeta).toMatchObject({
          cliId: 'codex',
          failoverFrom: 'antigravity',
          failoverReason: 'verification_required',
          failurePhase: 'cold_start',
        });

        const agyPromptsAfterPhase2 = readTraceEntries(traceFile).filter(
          (t) => t.cli === 'agy-acp' && t.event === 'prompt',
        ).length;
        expect(agyPromptsAfterPhase2).toBe(agyPromptsBeforePhase2);
        expect(
          readTraceEntries(traceFile).filter(
            (t) => t.cli === 'codex' && t.marker === 'COOLDOWN_SIBLING_CHECK',
          ),
        ).toHaveLength(1);

        const phase2FailoverEvent = capturedBridgeEvents.find(
          (e) => e.event === 'turn_failover_triggered' && e.fields.turn_id === phase2Reply.id,
        );
        expect(phase2FailoverEvent?.fields).toMatchObject({
          from_cli_id: 'antigravity',
          to_cli_id: 'codex',
          error_code: 'verification_required',
          cooldown_hit: true,
        });

        const phase2ServerLog = await waitServerLogForTurn(
          phase2Reply.id,
          'phase 2 server agent_turn_finished log',
        );
        expect(phase2ServerLog).toMatchObject({
          status: 'completed',
          used_fallback: true,
          failure_phase: 'cold_start',
        });

        // =========================================================================
        // PHASE 3 (Counterexample 1): Manual Retry on No-Fallback Primary During Active Cooldown
        // Cooldown MUST NOT lock out manual retry when no fallbackRuntime is configured,
        // and primary success MUST clear the shared auth-pool cooldown.
        // =========================================================================
        const phase3Reply = await sendMentionAndWaitReply(
          leadReg.agent.id,
          SANITIZED_LEAD_BOT_NAME,
          SANITIZED_MANUAL_RETRY_PROMPT,
          'phase 3 manual retry recovery during cooldown',
        );
        expect(phase3Reply.card?.status).toBe('completed');
        expect(phase3Reply.content).toBe(SANITIZED_MANUAL_RETRY_RECOVERY_REPLY);
        expect(phase3Reply.adapterMeta?.failoverFrom).toBeUndefined();
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(1);

        // =========================================================================
        // PHASE 4 (Counterexample 2): Mid-Turn Verification Required on Fallback-Configured Bot
        // After 2 write/build tool steps, MUST NOT auto-fallback to fake-codex (zero duplicate
        // side effects!), MUST surface both tool count & skipped-fallback warning, and MUST
        // log `failure_phase: 'mid_turn'` without `used_fallback`.
        // =========================================================================
        const phase4Reply = await sendMentionAndWaitReply(
          siblingReg.agent.id,
          SANITIZED_SIBLING_BOT_NAME,
          SANITIZED_MIDTURN_FALLBACK_GUARD_PROMPT,
          'phase 4 mid-turn fallback guard failure',
        );
        expect(phase4Reply.card?.status).toBe('failed');
        expect(phase4Reply.content).toContain('Antigravity ACP error: Verification Required');
        expect(phase4Reply.content).toContain('mid-turn after 2 tool step(s)');
        expect(phase4Reply.content).toContain('skipped automatic fallback to avoid duplicate side effects');
        expect(phase4Reply.adapterMeta).toMatchObject({
          errorClass: 'account_or_quota',
          errorCode: 'verification_required',
          failurePhase: 'mid_turn',
        });
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(1);
        expect(
          capturedBridgeEvents.filter(
            (e) => e.event === 'turn_failover_triggered' && e.fields.turn_id === phase4Reply.id,
          ),
        ).toHaveLength(0);

        const phase4ServerLog = await waitServerLogForTurn(
          phase4Reply.id,
          'phase 4 server agent_turn_finished log',
        );
        expect(phase4ServerLog).toMatchObject({
          status: 'failed',
          error_class: 'account_or_quota',
          error_code: 'verification_required',
          failure_phase: 'mid_turn',
        });
        expect(phase4ServerLog.used_fallback).toBeUndefined();

        // Clear shared cooldown tripped by Phase 4 before Phase 5 primary tests
        const clearCooldownReply = await sendMentionAndWaitReply(
          leadReg.agent.id,
          SANITIZED_LEAD_BOT_NAME,
          `${SANITIZED_MANUAL_RETRY_PROMPT} (reset)`,
          'clear cooldown before phase 5',
        );
        expect(clearCooldownReply.card?.status).toBe('completed');

        // =========================================================================
        // PHASE 5: Recovery Boundary Matrix (Transient Retry vs Scope & Mid-Turn No-Retry)
        // 5a: Cold-start transient 503 retries once on primary and succeeds (0 fallback calls).
        // 5b (Counterexample 3a): scope_or_config auth error never retries & never falls back.
        // 5c (Counterexample 3b): mid-turn transient 503 after tool step never retries or falls back.
        // =========================================================================
        const phase5aReply = await sendMentionAndWaitReply(
          siblingReg.agent.id,
          SANITIZED_SIBLING_BOT_NAME,
          SANITIZED_COLD_TRANSIENT_PROMPT,
          'phase 5a cold-start transient 503 auto-retry',
        );
        expect(phase5aReply.card?.status).toBe('completed');
        expect(phase5aReply.content).toBe(SANITIZED_COLD_TRANSIENT_RECOVERED_REPLY);
        expect(phase5aReply.adapterMeta?.failoverFrom).toBeUndefined();
        expect(
          readTraceEntries(traceFile).filter((t) => t.marker === 'COLD_TRANSIENT_503_ONCE'),
        ).toHaveLength(2);
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(1);

        const phase5bReply = await sendMentionAndWaitReply(
          siblingReg.agent.id,
          SANITIZED_SIBLING_BOT_NAME,
          SANITIZED_SCOPE_UNAUTH_PROMPT,
          'phase 5b scope_or_config no-retry/no-fallback guard',
        );
        expect(phase5bReply.card?.status).toBe('failed');
        expect(phase5bReply.content).toContain('You are not logged into Antigravity');
        expect(phase5bReply.adapterMeta).toMatchObject({
          errorClass: 'scope_or_config',
          errorCode: 'auth_required',
          failurePhase: 'cold_start',
        });
        expect(
          readTraceEntries(traceFile).filter((t) => t.marker === 'SCOPE_NOT_LOGGED_IN'),
        ).toHaveLength(1);
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(1);

        const phase5bServerLog = await waitServerLogForTurn(
          phase5bReply.id,
          'phase 5b server agent_turn_finished log',
        );
        expect(phase5bServerLog).toMatchObject({
          status: 'failed',
          error_class: 'scope_or_config',
          error_code: 'auth_required',
          failure_phase: 'cold_start',
        });

        const phase5cReply = await sendMentionAndWaitReply(
          siblingReg.agent.id,
          SANITIZED_SIBLING_BOT_NAME,
          SANITIZED_MIDTURN_TRANSIENT_PROMPT,
          'phase 5c mid-turn transient no-retry guard',
        );
        expect(phase5cReply.card?.status).toBe('failed');
        expect(phase5cReply.content).toContain('mid-turn after 1 tool step(s)');
        expect(phase5cReply.adapterMeta).toMatchObject({
          errorClass: 'transient',
          errorCode: 'upstream_unavailable',
          failurePhase: 'mid_turn',
        });
        expect(
          readTraceEntries(traceFile).filter((t) => t.marker === 'MIDTURN_STREAM_IDLE_TIMEOUT'),
        ).toHaveLength(1);
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(1);

        // =========================================================================
        // PHASE 6: Cold-Start Geo-Restricted Failover & Browser Capability-Gap Disclosure
        // 6a: Cold-start `User location is not supported` fails over to codex with explicit notice.
        // 6b (Counterexample 4): Browser-capable codex-app cold-start quota failover to antigravity
        //     visibly warns about missing `原生 Chrome 浏览器插件` and sets `capability_gap: true`.
        // =========================================================================
        const phase6aReply = await sendMentionAndWaitReply(
          siblingReg.agent.id,
          SANITIZED_SIBLING_BOT_NAME,
          SANITIZED_GEO_RESTRICTED_PROMPT,
          'phase 6a cold-start geo-restricted failover',
        );
        expect(phase6aReply.card?.status).toBe('completed');
        expect(phase6aReply.content.startsWith(
          `> 已从 \`antigravity\` 自动切换至备用 \`codex (${SANITIZED_FALLBACK_MODEL})\`（原因：上游地区受限）。`,
        )).toBe(true);
        expect(phase6aReply.content).toContain(SANITIZED_FALLBACK_REPLY_GEO);
        expect(phase6aReply.adapterMeta).toMatchObject({
          cliId: 'codex',
          failoverFrom: 'antigravity',
          failoverReason: 'geo_restricted',
          failurePhase: 'cold_start',
        });
        expect(readTraceEntries(traceFile).filter((t) => t.cli === 'codex')).toHaveLength(2);
        const phase6aFailoverEvent = capturedBridgeEvents.find(
          (e) => e.event === 'turn_failover_triggered' && e.fields.turn_id === phase6aReply.id,
        );
        expect(phase6aFailoverEvent?.fields).toMatchObject({
          from_cli_id: 'antigravity',
          to_cli_id: 'codex',
          error_code: 'geo_restricted',
        });

        const phase6bReply = await sendMentionAndWaitReply(
          browserQaReg.agent.id,
          SANITIZED_BROWSER_QA_BOT_NAME,
          SANITIZED_BROWSER_QA_PROMPT,
          'phase 6b codex-app browser capability-gap failover',
        );
        expect(phase6bReply.card?.status).toBe('completed');
        expect(phase6bReply.content.startsWith(
          '> 已从 `codex-app` 自动切换至备用 `antigravity`（原因：上游配额耗尽；注意备用运行时不含原生 Chrome 浏览器插件）。',
        )).toBe(true);
        expect(phase6bReply.content).toContain(SANITIZED_BROWSER_QA_FALLBACK_REPLY);
        expect(phase6bReply.adapterMeta).toMatchObject({
          cliId: 'antigravity',
          failoverFrom: 'codex-app',
          failoverReason: 'quota_exhausted',
          failurePhase: 'cold_start',
        });
        const phase6bFailoverEvent = capturedBridgeEvents.find(
          (e) => e.event === 'turn_failover_triggered' && e.fields.turn_id === phase6bReply.id,
        );
        expect(phase6bFailoverEvent?.fields).toMatchObject({
          from_cli_id: 'codex-app',
          to_cli_id: 'antigravity',
          error_code: 'quota_exhausted',
          capability_gap: true,
        });

        // =========================================================================
        // PHASE 7: Offline 24h Bridge Health Digest Verification (`ops-sync-team.mjs`)
        // Feeds the real captured `bridge.turn_failed` JSON lines + sanitized config into
        // `auditConfigDir` and verifies Tier-1 fallback audit + 24h error summary counts.
        // =========================================================================
        const opsAuditDir = path.join(dir, 'ops-audit-state');
        fs.mkdirSync(opsAuditDir, { recursive: true });
        fs.writeFileSync(
          path.join(opsAuditDir, 'config.json'),
          JSON.stringify({
            serverUrl: 'https://workspace.example.test',
            localAgents: [
              {
                externalId: SANITIZED_LEAD_BOT_EXTERNAL_ID,
                name: SANITIZED_LEAD_BOT_NAME,
                cliId: 'antigravity',
                workingDir: workDir,
              },
              {
                externalId: SANITIZED_SIBLING_BOT_EXTERNAL_ID,
                name: SANITIZED_SIBLING_BOT_NAME,
                cliId: 'antigravity',
                workingDir: workDir,
                runtime: {
                  fallbackRuntime: {
                    cliId: 'codex',
                    model: SANITIZED_FALLBACK_MODEL,
                  },
                },
              },
            ],
          }),
        );
        fs.writeFileSync(
          path.join(opsAuditDir, 'bridge.log'),
          capturedBridgeLogLines.join('\n') + '\n',
        );

        const audit = await auditConfigDir(opsAuditDir, {
          offline: true,
          repoRoot: REPO_ROOT,
        });
        expect(audit.bridgeHealth24h.present).toBe(true);
        expect(audit.bridgeHealth24h.turnFailed).toBe(4);
        expect(audit.bridgeHealth24h.verificationRequired).toBe(2);
        expect(
          audit.findings.some(
            (f: { kind: string; bot?: string }) =>
              f.kind === 'no_fallback_runtime' && f.bot === SANITIZED_LEAD_BOT_NAME,
          ),
        ).toBe(true);
        expect(
          audit.findings.some(
            (f: { kind: string; bot?: string }) =>
              f.kind === 'no_fallback_runtime' && f.bot === SANITIZED_SIBLING_BOT_NAME,
          ),
        ).toBe(false);
        expect(
          audit.findings.some((f: { kind: string }) => f.kind === 'bridge_verification_required_24h'),
        ).toBe(true);
        expect(
          audit.findings.some((f: { kind: string }) => f.kind === 'bridge_turn_failed_24h'),
        ).toBe(true);
      } finally {
        console.error = origConsoleError;
        try {
          ws?.close();
        } catch {
          // ignore
        }
        try {
          bridge?.stop();
        } catch {
          // ignore
        }
        try {
          server.kill();
        } catch {
          // ignore
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
