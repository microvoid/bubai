import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { AUTH_DDL } from '../../packages/auth/src/index';
import { openChatDatabase } from '../../packages/db/src/index';
import { BubaiClient, type Message } from '../../packages/chat-client/src/index';
import { PiHistory } from '../../packages/bub-agent/src/pi-history';
import {
  buildDirectTurnPromptWithMeta,
  openSessions,
  startDirectBridge,
} from '../../packages/bot-adapters/src/runtimes/cli/index';
import {
  openTurnJournal,
  startRuntimeBridge,
} from '../../packages/bot-adapters/src/transports/gateway/index';
import { TurnLimiter } from '../../packages/bot-adapters/src/core/process/index';
import { createPiProvider } from '../../apps/cli/src/bridge-pi';
import {
  auditSanitizedFixtureText,
  buildSanitizedLongThreadMessages,
  SANITIZED_7D_REPLAY_DATASET,
  seedSanitized7dChannelInDb,
} from '../fixtures/sanitized-7d-channel-replay';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';

const SERVER_CMD = resolveServerCommand();
const FIXTURE_FILE = path.resolve(import.meta.dir, '../fixtures/sanitized-7d-channel-replay.ts');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const TINY_PNG_B64 = TINY_PNG.toString('base64');

async function until<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  description: string,
  timeout = 30_000,
  pollMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(pollMs);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function startApiServer(dataDir: string, port: number) {
  return Bun.spawn([SERVER_CMD.command, ...SERVER_CMD.args], {
    cwd: dataDir,
    env: {
      ...process.env,
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '',
      DATABASE_URL: '',
      DATA_DIR: dataDir,
      S3_BUCKET: '',
      UPLOAD_DIR: path.join(dataDir, 'uploads'),
      PORT: String(port),
      BUBAI_BIND_HOST: '127.0.0.1',
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
      BUBAI_AUTH_REQUIRED: 'true',
      BOTMUX_DISABLED: 'true',
      BUBAI_BOT_TOKEN: '',
      NODE_ENV: 'development',
    },
    stdout: Bun.file(path.join(dataDir, 'server.out')),
    stderr: Bun.file(path.join(dataDir, 'server.err')),
  });
}

async function waitForServer(
  server: ReturnType<typeof startApiServer>,
  baseUrl: string,
  dataDir: string,
) {
  await until(
    async () => {
      if (server.exitCode !== null) {
        const err = fs.existsSync(path.join(dataDir, 'server.err'))
          ? fs.readFileSync(path.join(dataDir, 'server.err'), 'utf8')
          : '';
        throw new Error(`BubAI API exited early (${server.exitCode}): ${err}`);
      }
      return await fetch(`${baseUrl}/healthz`)
        .then((r) => (r.ok ? true : undefined))
        .catch(() => undefined);
    },
    'BubAI API /healthz',
    60_000,
    120,
  );
}

function sseText(
  text: string,
  opts?: {
    reasoning?: string;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  },
): Response {
  const chunks: string[] = [];
  if (opts?.reasoning) {
    chunks.push(
      'data: ' +
        JSON.stringify({
          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: opts.reasoning }, finish_reason: null }],
        }),
    );
  }
  chunks.push(
    'data: ' +
      JSON.stringify({
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      }),
  );
  if (opts?.usage) {
    chunks.push('data: ' + JSON.stringify({ choices: [], usage: opts.usage }));
  }
  chunks.push('data: [DONE]');
  return new Response(chunks.join('\n\n') + '\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function sseToolCalls(
  calls: ReadonlyArray<{ id: string; name: string; args: Record<string, unknown> }>,
): Response {
  const delta = {
    role: 'assistant',
    tool_calls: calls.map((c, index) => ({
      index,
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: JSON.stringify(c.args) },
    })),
  };
  return new Response(
    'data: ' +
      JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

const FAKE_DIRECT_CLAUDE_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const resumeIdx = args.indexOf('--resume');
const resumedSession = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const sessionId = resumedSession || ('direct-sess-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
const logPath = process.env.E2E_DIRECT_LOG;
fs.appendFileSync(logPath, JSON.stringify({
  turnId: process.env.BUBAI_TURN_ID || null,
  threadId: process.env.BUBAI_THREAD_ID || null,
  resumedSession,
  sessionId,
  prompt,
}) + '\\n');
console.log(JSON.stringify({ type: 'system', session_id: sessionId }));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  result: 'DIRECT_CONTEXT_VERIFIED:' + sessionId,
  session_id: sessionId,
}));
`;

describe('Sanitized 7-Day Channel Replay & PiBot L1–L4 + P0–P2 E2E', () => {
  test('fixture is 100% sanitized, preserves 7-day production traffic topology, and replays long threads with 0 PiHistory cache bust', () => {
    const rawFixtureSource = fs.readFileSync(FIXTURE_FILE, 'utf8');
    // Audit the serialized dataset payload (excluding regex definitions in the TS file)
    const serializedDataset = JSON.stringify(SANITIZED_7D_REPLAY_DATASET);
    expect(auditSanitizedFixtureText(serializedDataset)).toEqual([]);
    // Also verify no real LAN IP, user home path, production domain, or credential sits anywhere in the fixture source
    const sourceWithoutRuleLines = rawFixtureSource
      .split('\n')
      .filter((line) => !line.includes('{ rule:'))
      .join('\n');
    expect(auditSanitizedFixtureText(sourceWithoutRuleLines)).toEqual([]);

    // Counterexample N1: sanitizer reliably catches leaked LAN IPs, user home paths, prod origin, tokens, real UUIDs & emails
    const syntheticLeakSample = [
      'host=10.37.112.91',
      'path=/Users/alice/Projects/secret-repo',
      'auth=Bearer supersecrettokenvalue123456',
      'bot=bot_1234567890abcdef123456',
      'url=https://bubai.app/channel/123',
      'uuid=b700c496-6a41-4083-8b90-1cc312a8026e',
      'email=person@company.internal',
    ].join('\n');
    const caughtRules = new Set(auditSanitizedFixtureText(syntheticLeakSample).map((f) => f.rule));
    expect(caughtRules.has('private_rfc1918_10_ip')).toBe(true);
    expect(caughtRules.has('real_user_home_path')).toBe(true);
    expect(caughtRules.has('bearer_token')).toBe(true);
    expect(caughtRules.has('bubai_bot_token')).toBe(true);
    expect(caughtRules.has('prod_origin_url')).toBe(true);
    expect(caughtRules.has('real_uuid_v4')).toBe(true);
    expect(caughtRules.has('non_example_email')).toBe(true);

    // Exact 7-day production traffic topology parity across all 12 sanitized channels
    const channels = SANITIZED_7D_REPLAY_DATASET.channels;
    const sum = (fn: (c: (typeof channels)[number]) => number) =>
      channels.reduce((acc, ch) => acc + fn(ch), 0);
    expect(channels.length).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.activeChannels7d);
    expect(sum((c) => c.messages7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.totalMessages7d);
    expect(sum((c) => c.threads7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.totalThreads7d);
    expect(sum((c) => c.botTurns7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.totalBotTurns7d);
    expect(sum((c) => c.imageAttachments7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.totalImageAttachments7d);
    expect(sum((c) => c.totalAttachments7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.totalAttachments7d);
    expect(sum((c) => c.slowTurns30s7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.slowTurns30s7d);
    expect(sum((c) => c.sameBotCollisions7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.sameBotCollisions7d);
    expect(sum((c) => c.crossBotConcurrent7d)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.crossBotConcurrent7d);
    expect(sum((c) => c.piHistoryIdleEvictions30m)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.piHistoryIdleEvictions30m);
    expect(sum((c) => c.windowTruncatedScopes24Kb)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.windowTruncatedScopes24Kb);
    expect(sum((c) => c.threadsOver20Msgs)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.threadsOver20Msgs);
    expect(sum((c) => c.p2SummarizedThreads)).toBe(SANITIZED_7D_REPLAY_DATASET.expectedTotals.p2SummarizedThreads);

    // Replay 80-message sanitized hotspot thread (>360KB, >30m gaps) through real PiHistory + 24KB sliding window
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-7d-replay-hist-'));
    try {
      const longMsgs = buildSanitizedLongThreadMessages(80, 4_500);
      const piMsgs: AgentMessage[] = longMsgs.map((m) =>
        m.role === 'agent'
          ? {
              role: 'assistant',
              content: [{ type: 'text', text: m.content }],
              api: 'openai-completions',
              provider: 'openai',
              model: 'gpt-4o-mini',
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'stop',
              timestamp: m.createdAt,
            }
          : {
              role: 'user',
              content: [{ type: 'text', text: m.content }],
              timestamp: m.createdAt,
            },
      );
      const hist = new PiHistory(undefined, undefined, undefined, { sessionDir: tmpDir });
      hist.set('hotspot-scope', piMsgs);
      expect(hist.get('hotspot-scope')).toHaveLength(80);

      // Fresh PiHistory instance reloads full 80-message Append-Only JSONL tree from disk (0 amnesia)
      const reloaded = new PiHistory(undefined, undefined, undefined, { sessionDir: tmpDir });
      expect(reloaded.get('hotspot-scope')).toHaveLength(80);

      // Same sanitized long thread triggers P0 24KB sliding-window truncation with explicit CLI recall hint
      const built = buildDirectTurnPromptWithMeta(
        {
          eventId: 'evt-replay',
          type: 'turn.requested',
          botId: 'bot-render-dev',
          turnId: 'turn-replay',
          channel: { id: 'ch-01', name: 'studio-render-lab', kind: 'channel', topic: '', replyMode: 'follow_source' },
          threadId: 'th-render-01',
          triggerMessage: {
            id: 'trig-replay',
            senderId: 'u-alex',
            senderName: 'Alex',
            senderRole: 'human',
            content: 'Summarize earlier decisions',
            attachments: [],
          },
          replyTarget: { channelId: 'ch-01', threadId: 'th-render-01', messageId: 'turn-replay' },
          history: longMsgs,
          outboundApi: {
            endpoint: 'https://workspace.example.test/api/bot/messages',
            progressEndpoint: 'https://workspace.example.test/api/bot/messages/turn-replay/progress',
            botId: 'bot-render-dev',
            channelId: 'ch-01',
            threadId: 'th-render-01',
            placeholderMessageId: 'turn-replay',
          },
        },
        'claude',
        false,
      );
      expect(built.historyTruncatedCount).toBeGreaterThan(0);
      expect(built.prompt).toContain('bub chat history');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('full-stack real API + PGlite + PiBot & Direct bridges verify L1–L4 & P0–P2 invariants and adversarial counterexamples', async () => {
    const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bub-7d-e2e-full-')));
    const dataDir = path.join(rootDir, 'data');
    const piStateDir = path.join(rootDir, 'pi-state');
    const directStateDir = path.join(rootDir, 'direct-state');
    const workspaceDir = path.join(rootDir, 'workspace');
    const outsideHomeDir = path.join(rootDir, 'synthetic-outside-home');
    const directCaptureLog = path.join(rootDir, 'direct-captures.jsonl');

    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(piStateDir, { recursive: true });
    fs.mkdirSync(directStateDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(outsideHomeDir, '.bubai'), { recursive: true });
    fs.mkdirSync(path.join(outsideHomeDir, '.ssh'), { recursive: true });

    // Synthetic workspace files & outside security canary files (NEVER touches real ~/.bubai or ~/.ssh!)
    const wsPngPath = path.join(workspaceDir, 'render-check.png');
    fs.writeFileSync(wsPngPath, TINY_PNG);
    const leakyFilePath = path.join(workspaceDir, 'leaky-log.txt');
    fs.writeFileSync(
      leakyFilePath,
      'Normal check line with bot_canary_secret_1234567890abcdef and Bearer synthetic_bearer_secret_9876543210',
      'utf8',
    );
    const crlfBomFilePath = path.join(workspaceDir, 'shader-config.ts');
    fs.writeFileSync(
      crlfBomFilePath,
      '\uFEFFexport function qualityPreset() {   \r\n  return "draft";  \r\n}\r\n',
      'utf8',
    );
    const dupFilePath = path.join(workspaceDir, 'ambiguous.ts');
    fs.writeFileSync(dupFilePath, 'const tier = 1;  \r\nconst tier = 1;\r\n', 'utf8');

    const fakeConfigCanary = path.join(outsideHomeDir, '.bubai', 'config.json');
    const fakeSshCanary = path.join(outsideHomeDir, '.ssh', 'id_ed25519_synthetic');
    fs.writeFileSync(fakeConfigCanary, '{"token":"SYNTHETIC_OUTSIDE_CONFIG_CANARY"}', 'utf8');
    fs.writeFileSync(fakeSshCanary, 'SYNTHETIC_OUTSIDE_SSH_CANARY', 'utf8');

    const fakeClaudeBin = path.join(rootDir, 'claude');
    fs.writeFileSync(fakeClaudeBin, FAKE_DIRECT_CLAUDE_SCRIPT, { mode: 0o700 });

    // Local OpenAI-compatible SSE LLM server driven by real @mariozechner/pi-ai HTTP client
    type LlmRequestRecord = {
      model: string;
      messages: Array<Record<string, unknown>>;
      raw: string;
      headers: Record<string, string>;
    };
    const llmRequests: LlmRequestRecord[] = [];
    let overflowTriggeredOnce = false;
    let securityStep = 0;
    let l4Step = 0;
    let visionToolStep = 0;
    let nonVisionToolStep = 0;
    let spilledTempFilePath = '';

    const llmServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (!url.pathname.endsWith('/chat/completions')) {
          return new Response('not found', { status: 404 });
        }
        const raw = await req.text();
        const body = JSON.parse(raw) as { model: string; messages: Array<Record<string, unknown>> };
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        llmRequests.push({ model: body.model, messages: body.messages, raw, headers });

        let scenarioMsgIdx = -1;
        let scenarioTag = '';
        for (let i = body.messages.length - 1; i >= 0; i -= 1) {
          const m = body.messages[i];
          if (m?.role !== 'user') continue;
          const matches = [...JSON.stringify(m.content).matchAll(/\[E2E_[A-Z0-9_]+\]/g)];
          const lastMatch = matches.at(-1);
          if (lastMatch) {
            scenarioMsgIdx = i;
            scenarioTag = lastMatch[0];
            break;
          }
        }
        const tailSinceScenario = scenarioMsgIdx >= 0 ? body.messages.slice(scenarioMsgIdx + 1) : [];
        const hasToolResultInTurn = tailSinceScenario.some((m) => m?.role === 'tool');

        // Scenario L1-1 (Vision ON): receive uploaded PNG image_url, call read_file on render-check.png, verify BOTH image blocks reach LLM
        if (scenarioTag === '[E2E_L1_VISION_ON]') {
          if (!hasToolResultInTurn && visionToolStep === 0) {
            visionToolStep = 1;
            return sseToolCalls([
              { id: 'call-read-png', name: 'read_file', args: { path: 'render-check.png' } },
            ]);
          }
          const sawUploadedImg = JSON.stringify(body.messages[scenarioMsgIdx]?.content ?? '').includes(
            `data:image/png;base64,${TINY_PNG_B64}`,
          );
          const sawToolReadImg = JSON.stringify(tailSinceScenario).includes(
            `data:image/png;base64,${TINY_PNG_B64}`,
          );
          return sseText(`VISION_ON_OK:uploadedImage=${sawUploadedImg}:toolReadImage=${sawToolReadImg}`);
        }

        // Scenario L1-1 Counterexample (Vision OFF): attempt read_file on render-check.png; convertToLlm MUST strip PNG blocks!
        if (scenarioTag === '[E2E_L1_VISION_OFF]') {
          if (!hasToolResultInTurn && nonVisionToolStep === 0) {
            nonVisionToolStep = 1;
            return sseToolCalls([
              { id: 'call-nv-read-png', name: 'read_file', args: { path: 'render-check.png' } },
            ]);
          }
          const leakedPng = raw.includes(`data:image/png;base64,${TINY_PNG_B64}`);
          const sawOmittedNotice = raw.includes('Image omitted (image/png)');
          return sseText(`VISION_OFF_OK:leakedPng=${leakedPng}:omitted=${sawOmittedNotice}`);
        }

        // Scenario L2-1 & L2-2: adversarial outside read_file + grep_search + leaky file scrub + streaming shell + thinking
        if (scenarioTag === '[E2E_L2_SECURITY_AND_STREAM]') {
          if (!hasToolResultInTurn && securityStep === 0) {
            securityStep = 1;
            return sseToolCalls([
              { id: 'call-esc-cfg', name: 'read_file', args: { path: fakeConfigCanary } },
              { id: 'call-esc-ssh', name: 'grep_search', args: { pattern: 'CANARY', path: path.join(outsideHomeDir, '.ssh') } },
              { id: 'call-leaky', name: 'read_file', args: { path: 'leaky-log.txt' } },
              {
                id: 'call-stream-sh',
                name: 'shell_exec',
                args: {
                  command: `node -e "console.log('STREAM_TICK_1'); setTimeout(() => console.log('STREAM_TICK_2'), 250);"`,
                },
              },
            ]);
          }
          const leakedConfig = raw.includes('SYNTHETIC_OUTSIDE_CONFIG_CANARY');
          const leakedSsh = raw.includes('SYNTHETIC_OUTSIDE_SSH_CANARY');
          const leakedBotToken = raw.includes('bot_canary_secret_1234567890abcdef');
          const leakedBearer = raw.includes('synthetic_bearer_secret_9876543210');
          const scrubbedRedacted = raw.includes('[redacted]');
          return sseText(
            `L2_SEC_OK:cfgLeak=${leakedConfig}:sshLeak=${leakedSsh}:tokLeak=${leakedBotToken}:bearerLeak=${leakedBearer}:redacted=${scrubbedRedacted}`,
            { reasoning: 'Verifying L2 security boundary and streaming progress' },
          );
        }

        // Scenario L4-1 & L4-2: >32KB shell spill + read_file on temp file + BOM/CRLF fuzzy edit + ambiguous edit negative check
        if (scenarioTag === '[E2E_L4_TOOLS]') {
          if (!hasToolResultInTurn && l4Step === 0) {
            l4Step = 1;
            return sseToolCalls([
              {
                id: 'call-big-spill',
                name: 'shell_exec',
                args: {
                  command: `node -e "console.log('HEAD_MARKER_7D_SPILL'); process.stdout.write('Q'.repeat(45000)); console.log('\\nTAIL_MARKER_7D_END');"`,
                },
              },
            ]);
          }
          if (l4Step === 1) {
            l4Step = 2;
            const spillMatch = raw.match(/full output saved to temp file:\s*([^\s"\\]+)/);
            spilledTempFilePath = spillMatch?.[1] ?? '';
            return sseToolCalls([
              { id: 'call-read-spill', name: 'read_file', args: { path: spilledTempFilePath, startLine: 1, endLine: 1 } },
              {
                id: 'call-fuzzy-edit',
                name: 'edit_file',
                args: {
                  path: 'shader-config.ts',
                  oldText: 'export function qualityPreset() {\n  return “draft”;\n}',
                  newText: 'export function qualityPreset() {\n  return "production";\n}',
                },
              },
              {
                id: 'call-ambiguous-edit',
                name: 'edit_file',
                args: {
                  path: 'ambiguous.ts',
                  oldText: 'const tier = 1;',
                  newText: 'const tier = 2;',
                },
              },
            ]);
          }
          const sawHead = raw.includes('HEAD_MARKER_7D_SPILL');
          const sawFuzzy = raw.includes('fuzzy match');
          const sawAmbiguousErr = raw.includes('matched 2 occurrences');
          return sseText(`L4_TOOLS_OK:spillHead=${sawHead}:fuzzy=${sawFuzzy}:ambiguousRejected=${sawAmbiguousErr}`);
        }

        // Scenario L3-1 + L1-3: Store memory -> overflow compaction retry -> persist codename -> survive full bridge restart!
        if (scenarioTag === '[E2E_L3_SEED_MEMORY]') {
          return sseText('SEED_ACK:' + 'M'.repeat(1_200));
        }
        if (scenarioTag === '[E2E_L3_STORE_CODENAME]') {
          return sseText('CODENAME_STORED_ACK');
        }
        if (scenarioTag === '[E2E_L1_OVERFLOW_RETRY]') {
          if (!overflowTriggeredOnce) {
            overflowTriggeredOnce = true;
            return Response.json(
              {
                error: {
                  message: 'prompt is too long: 213462 tokens > 200000 maximum',
                  type: 'invalid_request_error',
                },
              },
              { status: 400 },
            );
          }
          return sseText('OVERFLOW_RECOVERED_OK');
        }
        if (scenarioTag === '[E2E_L3_RECALL_AFTER_RESTART]') {
          const remembered = raw.includes('CHECKPOINT_OMEGA_7D');
          const hasCompactionSummary = raw.includes('[Session Compaction Summary');
          return sseText(`RESTART_RECALL_OK:remembered=${remembered}:compacted=${hasCompactionSummary}`);
        }

        return sseText('DEFAULT_PI_OK');
      },
    });

    const apiPort = freePort();
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    let server: ReturnType<typeof startApiServer> | undefined;
    let piVisionBridge: Awaited<ReturnType<typeof startRuntimeBridge>> | undefined;
    let piTextBridge: Awaited<ReturnType<typeof startRuntimeBridge>> | undefined;
    let directBridge: Awaited<ReturnType<typeof startDirectBridge>> | undefined;
    let ownerWs: ReturnType<BubaiClient['connectWebSocket']> | undefined;

    try {
      // 1. Boot real API server + register owner & non-admin member + create org & channels
      server = startApiServer(dataDir, apiPort);
      await waitForServer(server, baseUrl, dataDir);

      const readMail = () => fs.readFileSync(path.join(dataDir, 'server.out'), 'utf8');
      const ownerSignin = await registerTestUser(baseUrl, 'alex@example.test', 'Alex', 'Replay-Pass-2026!', readMail);
      expect(ownerSignin.ok).toBe(true);
      const ownerIdent = (await ownerSignin.json()) as { token?: string; user: { id: string } };
      const ownerToken = ownerSignin.headers.get('set-auth-token') ?? ownerIdent.token;
      if (!ownerToken) throw new Error('Missing owner token');

      const ownerAuthHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Origin: baseUrl,
      };
      const orgRes = await fetch(`${baseUrl}/api/auth/organization/create`, {
        method: 'POST',
        headers: ownerAuthHeaders,
        body: JSON.stringify({ name: 'Sanitized Replay Lab', slug: 'sanitized-replay-lab' }),
      });
      expect(orgRes.status).toBe(200);
      const { id: orgId } = (await orgRes.json()) as { id: string };
      expect(
        (
          await fetch(`${baseUrl}/api/auth/organization/set-active`, {
            method: 'POST',
            headers: ownerAuthHeaders,
            body: JSON.stringify({ organizationId: orgId }),
          })
        ).status,
      ).toBe(200);

      // Register non-admin member Sam (for raw-thread RBAC 403 negative test)
      const memberSignin = await registerTestUser(baseUrl, 'sam@example.test', 'Sam', 'Replay-Member-2026!', readMail);
      expect(memberSignin.ok).toBe(true);
      const memberIdent = (await memberSignin.json()) as { token?: string; user: { id: string } };
      const memberToken = memberSignin.headers.get('set-auth-token') ?? memberIdent.token;
      if (!memberToken) throw new Error('Missing member token');

      const owner = new BubaiClient({ baseUrl, token: ownerToken });
      const { channel: adapterChannel } = await owner.createChannel({ name: 'adapter-core' });
      const { channel: privateVault } = await owner.createChannel({ name: 'private-vault' });

      // Provision bots on real API server
      const piVisionProv = await owner.provisionAgent({
        agentId: 'pi-studio-e2e',
        externalId: 'pi-studio-e2e',
        name: 'Pi Studio Bot',
        cliId: 'pi',
        channelId: adapterChannel.id,
        issueKey: true,
      });
      const piTextProv = await owner.provisionAgent({
        agentId: 'pi-text-e2e',
        externalId: 'pi-text-e2e',
        name: 'Pi Text Bot',
        cliId: 'pi',
        channelId: adapterChannel.id,
        issueKey: true,
      });
      const directCtxProv = await owner.provisionAgent({
        agentId: 'direct-ctx-e2e',
        externalId: 'direct-ctx-e2e',
        name: 'Direct Context Bot',
        cliId: 'claude',
        channelId: adapterChannel.id,
        issueKey: true,
      });
      const otherVaultProv = await owner.provisionAgent({
        agentId: 'other-vault-e2e',
        externalId: 'other-vault-e2e',
        name: 'Other Vault Bot',
        cliId: 'pi',
        channelId: privateVault.id,
        issueKey: true,
      });
      if (!piVisionProv.apiKey || !otherVaultProv.apiKey || !directCtxProv.apiKey) {
        throw new Error('Expected real scoped bot API keys from /api/agents/provision');
      }

      // Stop API briefly to seed sanitized 7-day workspace & member membership directly in real PGlite
      server.kill('SIGTERM');
      await server.exited;
      server = undefined;

      const db = await openChatDatabase({ dataDir, databaseUrl: '', beforeDdl: AUTH_DDL });
      const seeded = await seedSanitized7dChannelInDb(db.prisma, {
        channelId: adapterChannel.id,
        humanUserId: ownerIdent.user.id,
        agentId: piVisionProv.agent.id,
        agentName: piVisionProv.agent.name,
      });
      await db.prisma.$executeRawUnsafe(
        `INSERT INTO "member" (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', NOW())`,
        'mem-sam-e2e',
        orgId,
        memberIdent.user.id,
      );
      await db.prisma.channelMember.create({
        data: { channelId: adapterChannel.id, userId: memberIdent.user.id },
      });
      await db.close();

      // Restart real API server with seeded PGlite state
      server = startApiServer(dataDir, apiPort);
      await waitForServer(server, baseUrl, dataDir);

      // Activate org for member Sam
      expect(
        (
          await fetch(`${baseUrl}/api/auth/organization/set-active`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${memberToken}`,
              Origin: baseUrl,
            },
            body: JSON.stringify({ organizationId: orgId }),
          })
        ).status,
      ).toBe(200);

      // 2. Verify P0 + P2 Real HTTP Bot Channel Context Pull + Cross-Channel / Forged botId Isolation
      const piBotHeaders = { Authorization: `Bearer ${piVisionProv.apiKey}` };
      const otherBotHeaders = { Authorization: `Bearer ${otherVaultProv.apiKey}` };

      // Positive P0: ILIKE wildcard escaping (`%` and `_` matched literally; deleted/progress/running excluded)
      const searchRes = await fetch(
        `${baseUrl}/api/bot/channels/${adapterChannel.id}/search?q=${encodeURIComponent('100%_7d_exact')}`,
        { headers: piBotHeaders },
      );
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as { results: Array<{ id: string }> };
      expect(searchBody.results.map((r) => r.id)).toEqual([seeded.exactSearchMessageId]);

      // Positive P0: Full untruncated Canvas & all 7 Pins via Pull API
      const canvasRes = await fetch(`${baseUrl}/api/bot/channels/${adapterChannel.id}/canvas`, {
        headers: piBotHeaders,
      });
      expect(canvasRes.status).toBe(200);
      const canvasBody = (await canvasRes.json()) as { content: string; revision: number };
      expect(canvasBody.revision).toBe(seeded.canvasRevision);
      expect(canvasBody.content).toBe(seeded.oversizedCanvasFull);

      const pinsRes = await fetch(`${baseUrl}/api/bot/channels/${adapterChannel.id}/pins?limit=10`, {
        headers: piBotHeaders,
      });
      expect(pinsRes.status).toBe(200);
      const pinsBody = (await pinsRes.json()) as { pins: Array<{ id: string }> };
      expect(pinsBody.pins.length).toBe(seeded.expectedTotalPins);

      // Positive P2: /threads returns pinned winner + long thread, excludes isolated bridge & noisy thread summary
      const threadsRes = await fetch(`${baseUrl}/api/bot/channels/${adapterChannel.id}/threads?limit=10`, {
        headers: piBotHeaders,
      });
      expect(threadsRes.status).toBe(200);
      const threadsBody = (await threadsRes.json()) as {
        threads: Array<{ threadId: string; summary?: string }>;
      };
      const threadIds = threadsBody.threads.map((t) => t.threadId);
      expect(threadIds).toContain(seeded.pinnedThreadRootId);
      expect(threadIds).toContain(seeded.longThreadRootId);
      expect(threadIds).not.toContain(seeded.isolatedBridgeRootId);
      expect(JSON.stringify(threadsBody)).not.toContain('PRIVATE_BRIDGE_DECISION_MUST_NOT_LEAK');
      const pinnedThreadItem = threadsBody.threads.find((t) => t.threadId === seeded.pinnedThreadRootId);
      expect(pinnedThreadItem?.summary).toContain('[置顶结论 · Pi Studio Bot]');
      expect(pinnedThreadItem?.summary).toContain('Append-Only JSONL tree eliminates 94 idle evictions');

      // Counterexample N5: Non-member bot rejected 403 on all 4 endpoints; forged botId rejected 403; empty query 400
      for (const suffix of ['search?q=100%25', 'threads', 'pins', 'canvas']) {
        const denied = await fetch(`${baseUrl}/api/bot/channels/${adapterChannel.id}/${suffix}`, {
          headers: otherBotHeaders,
        });
        expect(denied.status).toBe(403);
      }
      const forged = await fetch(
        `${baseUrl}/api/bot/channels/${privateVault.id}/canvas?botId=${encodeURIComponent(otherVaultProv.agent.id)}`,
        { headers: piBotHeaders },
      );
      expect(forged.status).toBe(403);
      const emptyQuery = await fetch(`${baseUrl}/api/bot/channels/${adapterChannel.id}/search`, {
        headers: piBotHeaders,
      });
      expect(emptyQuery.status).toBe(400);

      // 3. Connect real PiBot Bridges (Vision ON + Vision OFF) and real Direct CLI Bridge (for P0/P1/P2 prompt verification)
      const startPiVision = async () => {
        const ready = Promise.withResolvers<void>();
        const bridge = await startRuntimeBridge(
          {
            stateDir: piStateDir,
            limiter: new TurnLimiter(4),
            serverUrl: baseUrl,
            token: ownerToken,
            channelRef: adapterChannel.id,
            onReady: () => ready.resolve(),
          },
          createPiProvider(
            baseUrl,
            [
              {
                externalId: piVisionProv.agent.id,
                name: piVisionProv.agent.name,
                profile: 'default',
                workingDir: workspaceDir,
                permissionMode: 'workspace-write',
              },
            ],
            {
              provider: 'openai',
              model: 'gpt-4o-mini',
              baseUrl: llmServer.url.href,
              apiKey: 'e2e-synthetic-llm-key',
              vision: true,
              reasoning: 'medium',
              thinkingBudgets: { medium: 4096 },
              cacheRetention: 'long',
              transport: 'sse',
            },
            undefined,
            piStateDir,
          ),
          openTurnJournal(baseUrl, 'pi-vision-e2e', piStateDir),
        );
        await ready.promise;
        return bridge;
      };

      piVisionBridge = await startPiVision();

      const textReady = Promise.withResolvers<void>();
      piTextBridge = await startRuntimeBridge(
        {
          stateDir: path.join(rootDir, 'pi-text-state'),
          limiter: new TurnLimiter(2),
          serverUrl: baseUrl,
          token: ownerToken,
          channelRef: adapterChannel.id,
          onReady: () => textReady.resolve(),
        },
        createPiProvider(
          baseUrl,
          [
            {
              externalId: piTextProv.agent.id,
              name: piTextProv.agent.name,
              profile: 'default',
              workingDir: workspaceDir,
              permissionMode: 'workspace-write',
            },
          ],
          {
            provider: 'openai',
            model: 'gpt-4o-mini',
            baseUrl: llmServer.url.href,
            apiKey: 'e2e-synthetic-llm-key',
            vision: false,
          },
          undefined,
          path.join(rootDir, 'pi-text-state'),
        ),
        openTurnJournal(baseUrl, 'pi-text-e2e', path.join(rootDir, 'pi-text-state')),
      );
      await textReady.promise;

      process.env.E2E_DIRECT_LOG = directCaptureLog;
      const directReady = Promise.withResolvers<void>();
      directBridge = await startDirectBridge(
        {
          stateDir: directStateDir,
          serverUrl: baseUrl,
          botToken: directCtxProv.apiKey,
          onReady: () => directReady.resolve(),
        },
        [
          {
            cliId: 'claude',
            externalId: directCtxProv.agent.id,
            name: directCtxProv.agent.name,
            executable: fakeClaudeBin,
            workingDir: workspaceDir,
            permissionMode: 'read-only',
          },
        ],
        2,
      );
      await directReady.promise;

      // Connect owner WebSocket and observe live progress updates
      let wsOpen = false;
      const observedProgressSteps: string[] = [];
      const wsEvents: unknown[] = [];
      ownerWs = owner.connectWebSocket({
        userId: ownerIdent.user.id,
        onStateChange: (s) => {
          wsOpen = s === 'open';
        },
        onEvent: (evt: any) => {
          wsEvents.push({ type: evt?.type, id: evt?.payload?.id ?? evt?.payload?.messageId, status: evt?.payload?.card?.status, err: evt?.payload?.error ?? evt?.payload?.message });
          const steps = evt?.payload?.progress?.steps ?? evt?.payload?.card?.progress?.steps ?? [];
          for (const st of steps) {
            if (st?.label) observedProgressSteps.push(String(st.label));
            if (st?.detail) observedProgressSteps.push(String(st.detail));
          }
        },
      });
      await until(() => wsOpen, 'owner WS connected');

      const sendAndAwaitReply = async (opts: {
        botId: string;
        content: string;
        threadId?: string;
        attachments?: unknown[];
        expectedPrefix: string;
      }): Promise<Message> => {
        const beforeList = opts.threadId
          ? (await owner.getThread(adapterChannel.id, opts.threadId)).replies
          : (await owner.getChannelMessages(adapterChannel.id, { limit: 50 })).messages;
        const existingIds = new Set(beforeList.map((m) => m.id));
        ownerWs!.send({
          type: 'message.send',
          payload: {
            senderId: ownerIdent.user.id,
            channelId: adapterChannel.id,
            content: opts.content,
            ...(opts.threadId ? { threadId: opts.threadId } : {}),
            ...(opts.attachments ? { attachments: opts.attachments } : {}),
          },
        });
        try {
          return await until<Message>(
            async () => {
              const list = opts.threadId
                ? (await owner.getThread(adapterChannel.id, opts.threadId)).replies
                : (await owner.getChannelMessages(adapterChannel.id, { limit: 50 })).messages;
              const freshBotMsgs = list.filter((m) => m.senderId === opts.botId && !existingIds.has(m.id));
              const failed = freshBotMsgs.find(
                (m) => m.card?.status === 'failed' || m.card?.status === 'timeout',
              );
              if (failed) {
                throw new Error(
                  `Bot turn settled with ${failed.card?.status} instead of "${opts.expectedPrefix}": ${failed.content}`,
                );
              }
              const wrongDone = freshBotMsgs.find(
                (m) => m.card?.status === 'completed' && !m.content.includes(opts.expectedPrefix),
              );
              if (wrongDone) {
                throw new Error(
                  `Bot turn completed with unexpected text (expected "${opts.expectedPrefix}"): ${wrongDone.content}`,
                );
              }
              const found = freshBotMsgs.find(
                (m) =>
                  m.card?.status === 'completed' &&
                  m.content.includes(opts.expectedPrefix),
              );
              return found ?? undefined;
            },
            `completed reply containing "${opts.expectedPrefix}"`,
            12_000,
            80,
          );
        } catch (err) {
          const latestMsgs = (await owner.getChannelMessages(adapterChannel.id, { limit: 10 })).messages.map((m) => ({
            id: m.id,
            senderId: m.senderId,
            threadId: m.threadId,
            status: m.card?.status,
            content: m.content.slice(0, 120),
          }));
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}\n` +
              `llmRequests=${llmRequests.length}\n` +
              `wsEvents=${JSON.stringify(wsEvents.slice(-10))}\n` +
              `latestMsgs=${JSON.stringify(latestMsgs)}`,
          );
        }
      };

      // 4. L1-1 (Vision ON): Upload real PNG via POST /api/uploads and verify ImageContent reaches LLM + read_file PNG
      const uploadForm = new FormData();
      uploadForm.set('file', new File([TINY_PNG], 'render-frame.png', { type: 'image/png' }));
      const uploadedPng = await owner.uploadFile(uploadForm);
      const visionReply = await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        content: `@${piVisionProv.agent.name} [E2E_L1_VISION_ON] Inspect uploaded screenshot`,
        attachments: [uploadedPng],
        expectedPrefix: 'VISION_ON_OK',
      });
      expect(visionReply.content).toBe('VISION_ON_OK:uploadedImage=true:toolReadImage=true');

      // Counterexample N2 (L1-1 Vision OFF): Non-vision PiBot strips PNG blocks via convertToLlm
      const nonVisionReply = await sendAndAwaitReply({
        botId: piTextProv.agent.id,
        content: `@${piTextProv.agent.name} [E2E_L1_VISION_OFF] Inspect render-check.png`,
        attachments: [uploadedPng],
        expectedPrefix: 'VISION_OFF_OK',
      });
      expect(nonVisionReply.content).toBe('VISION_OFF_OK:leakedPng=false:omitted=true');

      // 5. L2-1 & L2-2: Unified beforeToolCall blocks outside ~/.bubai & ~/.ssh, afterToolCall scrubs secrets, streaming progress flows
      const l2Reply = await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        content: `@${piVisionProv.agent.name} [E2E_L2_SECURITY_AND_STREAM] Run security & stream check`,
        expectedPrefix: 'L2_SEC_OK',
      });
      expect(l2Reply.content).toBe('L2_SEC_OK:cfgLeak=false:sshLeak=false:tokLeak=false:bearerLeak=false:redacted=true');
      expect(observedProgressSteps.some((s) => s.includes('shell_exec') || s.includes('STREAM_TICK'))).toBe(true);

      // 6. L4-1 & L4-2: shell_exec >32KB temp file spillover + BOM/CRLF fuzzy edit + ambiguous edit rejection
      const l4Reply = await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        content: `@${piVisionProv.agent.name} [E2E_L4_TOOLS] Run large stdout & fuzzy edit`,
        expectedPrefix: 'L4_TOOLS_OK',
      });
      expect(l4Reply.content).toBe('L4_TOOLS_OK:spillHead=true:fuzzy=true:ambiguousRejected=true');
      expect(spilledTempFilePath).toBeTruthy();
      expect(fs.existsSync(spilledTempFilePath)).toBe(true);
      const editedDisk = fs.readFileSync(crlfBomFilePath, 'utf8');
      expect(editedDisk.startsWith('\uFEFF')).toBe(true);
      expect(editedDisk).toContain('\r\n');
      expect(editedDisk).toBe('\uFEFFexport function qualityPreset() {\r\n  return "production";\r\n}\r\n');
      // Ambiguous edit left file untouched (Counterexample N6)
      expect(fs.readFileSync(dupFilePath, 'utf8')).toBe('const tier = 1;  \r\nconst tier = 1;\r\n');

      // 7. L1-3 + L3-1: Seed memory in thread -> trigger explicit overflow auto-compaction retry -> STOP & RESTART bridge -> recall memory + real raw-thread export!
      const memThreadRoot = seeded.longThreadRootId;
      await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        threadId: memThreadRoot,
        content: `@${piVisionProv.agent.name} [E2E_L3_SEED_MEMORY] Remember codename CHECKPOINT_OMEGA_7D`,
        expectedPrefix: 'SEED_ACK',
      });
      // Second seed turn so compaction has history to compact
      await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        threadId: memThreadRoot,
        content: `@${piVisionProv.agent.name} [E2E_L3_SEED_MEMORY] Additional context batch`,
        expectedPrefix: 'SEED_ACK',
      });
      // L1-3: Explicit context overflow error -> auto-compaction + retry -> completed!
      const overflowReply = await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        threadId: memThreadRoot,
        content: `@${piVisionProv.agent.name} [E2E_L1_OVERFLOW_RETRY] Trigger overflow recovery`,
        expectedPrefix: 'OVERFLOW_RECOVERED_OK',
      });
      expect(overflowTriggeredOnce).toBe(true);
      expect(overflowReply.content).toBe('OVERFLOW_RECOVERED_OK');

      // Store post-compaction memory fact before stopping & restarting the PiBot bridge
      await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        threadId: memThreadRoot,
        content: `@${piVisionProv.agent.name} [E2E_L3_STORE_CODENAME] Persist codename CHECKPOINT_OMEGA_7D across restart`,
        expectedPrefix: 'CODENAME_STORED_ACK',
      });

      // Completely STOP and destroy PiBot bridge (simulating >30m idle eviction + daemon restart!)
      piVisionBridge.stop();
      piVisionBridge = undefined;

      // Counterexample N4a: Exporting raw thread while PiBot is offline returns 409 BOT_OFFLINE
      const offlineExportRes = await fetch(
        `${baseUrl}/api/messages/${overflowReply.id}/raw-thread`,
        { headers: { Authorization: `Bearer ${ownerToken}` } },
      );
      expect(offlineExportRes.status).toBe(409);

      // Start brand-new PiBot bridge against the same piStateDir (Append-Only JSONL persistence!)
      piVisionBridge = await startPiVision();
      const recalledReply = await sendAndAwaitReply({
        botId: piVisionProv.agent.id,
        threadId: memThreadRoot,
        content: `@${piVisionProv.agent.name} [E2E_L3_RECALL_AFTER_RESTART] What is the saved codename?`,
        expectedPrefix: 'RESTART_RECALL_OK',
      });
      expect(recalledReply.content).toBe('RESTART_RECALL_OK:remembered=true:compacted=true');

      // Real end-to-end GET /api/messages/:id/raw-thread?download=1 over API <-> WS Gateway <-> PiBot JSONL store!
      const exportRes = await fetch(
        `${baseUrl}/api/messages/${recalledReply.id}/raw-thread?download=1`,
        { headers: { Authorization: `Bearer ${ownerToken}` } },
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('x-bubai-cli-id')).toBe('pi');
      expect(exportRes.headers.get('x-bubai-thread-format')).toBe('pi-session-jsonl');
      expect(exportRes.headers.get('content-disposition')).toContain('attachment; filename=');
      const exportedPayload = (await exportRes.json()) as { records?: Array<{ type: string }> };
      expect(Array.isArray(exportedPayload.records)).toBe(true);
      expect(exportedPayload.records!.length).toBeGreaterThanOrEqual(4);
      expect(exportedPayload.records![0]?.type).toBe('session');
      expect(exportedPayload.records!.some((r) => r.type === 'compaction')).toBe(true);

      // Counterexample N4b: Non-owner regular member Sam gets 403 THREAD_EXPORT_FORBIDDEN
      const forbiddenExport = await fetch(
        `${baseUrl}/api/messages/${recalledReply.id}/raw-thread`,
        { headers: { Authorization: `Bearer ${memberToken}` } },
      );
      expect(forbiddenExport.status).toBe(403);
      const forbiddenJson = (await forbiddenExport.json()) as { code?: string };
      expect(forbiddenJson.code).toBe('THREAD_EXPORT_FORBIDDEN');

      // Counterexample N4c: Exporting a human message gets 400 NOT_AGENT_MESSAGE
      const humanExport = await fetch(
        `${baseUrl}/api/messages/${seeded.exactSearchMessageId}/raw-thread`,
        { headers: { Authorization: `Bearer ${ownerToken}` } },
      );
      expect(humanExport.status).toBe(400);

      // 8. P0 + P1 + P2 Real Direct CLI Bridge Turn on the seeded sanitized workspace:
      //    - Turn 1 (main channel): receives budgeted <channel_context> (Canvas<=2000 + 5/7 Pins) + P2 threadSummary backflow (no isolated bridge leak!)
      //    - Turn 2 (thread with scheduled handoff): starts fresh session carrying <session_handoff> checkpoint!
      await sendAndAwaitReply({
        botId: directCtxProv.agent.id,
        content: `@${directCtxProv.agent.name} Overview of channel charter and thread conclusions`,
        expectedPrefix: 'DIRECT_CONTEXT_VERIFIED:',
      });

      const directTurn1ThreadReply = await sendAndAwaitReply({
        botId: directCtxProv.agent.id,
        threadId: seeded.pinnedThreadRootId,
        content: `@${directCtxProv.agent.name} Start phase 1 in pinned thread`,
        expectedPrefix: 'DIRECT_CONTEXT_VERIFIED:',
      });
      expect(directTurn1ThreadReply.content).toContain('DIRECT_CONTEXT_VERIFIED:');

      // Schedule a P1 handoff checkpoint on Direct CLI's session store (same path `bub chat handoff --summary` invokes)
      const directSessions = openSessions(directStateDir);
      const bindingKey = JSON.stringify([baseUrl, directCtxProv.agent.id, adapterChannel.id, seeded.pinnedThreadRootId]);
      await until(
        () => Boolean(directSessions.getRawEntry(bindingKey)?.session),
        'direct CLI thread session persisted before handoff',
        10_000,
      );
      directSessions.requestHandoff(bindingKey, {
        reason: 'manual_handoff',
        summary: 'HANDOFF_CHECKPOINT_7D_PHASE2',
      });

      await sendAndAwaitReply({
        botId: directCtxProv.agent.id,
        threadId: seeded.pinnedThreadRootId,
        content: `@${directCtxProv.agent.name} Continue phase 2 after handoff`,
        expectedPrefix: 'DIRECT_CONTEXT_VERIFIED:',
      });

      const directCaptures = fs
        .readFileSync(directCaptureLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { threadId: string | null; resumedSession: string | null; prompt: string });

      // Verify Turn 1 (main channel) P0 budgeted <channel_context> + P2 threadSummary backflow
      const mainCap = directCaptures.find((c) =>
        c.prompt.includes('Overview of channel charter and thread conclusions'),
      );
      expect(mainCap).toBeDefined();
      expect(mainCap!.prompt).toContain('<channel_context>');
      expect(mainCap!.prompt).toContain('bub chat canvas');
      expect(mainCap!.prompt).toContain('[置顶结论 · Pi Studio Bot]');
      expect(mainCap!.prompt).not.toContain('PRIVATE_BRIDGE_DECISION_MUST_NOT_LEAK');

      // Verify Turn 2 in thread started fresh session (resumedSession=null) and inherited <session_handoff>
      const handoffCap = directCaptures.find((c) =>
        c.prompt.includes('Continue phase 2 after handoff'),
      );
      expect(handoffCap).toBeDefined();
      expect(handoffCap!.resumedSession).toBeNull();
      expect(handoffCap!.prompt).toContain('<session_handoff>');
      expect(handoffCap!.prompt).toContain('HANDOFF_CHECKPOINT_7D_PHASE2');

      // Final sanity: ensure real HTTP LLM requests actually carried our PiBot turns (not mocked away)
      expect(llmRequests.length).toBeGreaterThanOrEqual(8);
    } finally {
      delete process.env.E2E_DIRECT_LOG;
      ownerWs?.close();
      piVisionBridge?.stop();
      piTextBridge?.stop();
      directBridge?.stop();
      llmServer.stop(true);
      if (server) {
        server.kill('SIGTERM');
        await server.exited.catch(() => {});
      }
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }, 120_000);
});
