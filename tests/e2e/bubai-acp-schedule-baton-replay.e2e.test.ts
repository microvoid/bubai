import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnLimiter } from '../../packages/bot-adapters/src/core/process/index';
import { startDirectBridge } from '../../packages/bot-adapters/src/runtimes/cli/provider';
import { BubaiClient, type AgentScheduleRun } from '../../packages/chat-client/src';
import {
  auditSanitizedScheduleBatonFixture,
  SANITIZED_BOT_EXTERNAL_ID,
  SANITIZED_BOT_NAME,
  SANITIZED_CHANNEL_NAME,
  SANITIZED_GENUINE_EMPTY_REPLY_QUERY,
  SANITIZED_HUMAN_CHECKIN_QUERY,
  SANITIZED_HUMAN_VISIBLE_REPLY_MD,
  SANITIZED_INCIDENT_PROFILE,
  SANITIZED_OTHER_CHANNEL_NAME,
  SANITIZED_SCHEDULE_A_PROMPT,
  SANITIZED_SCHEDULE_A_TITLE,
  SANITIZED_SCHEDULE_B_PROMPT,
  SANITIZED_SCHEDULE_B_TITLE,
  SANITIZED_SECOND_THREAD_ROOT_MESSAGE,
  SANITIZED_SILENT_BATON_COMBINED_REPLY,
  SANITIZED_SILENT_PATROL_REPLY_A,
  SANITIZED_SILENT_PATROL_REPLY_B,
  SANITIZED_THREAD_CONTEXT_NOTE,
  SANITIZED_THREAD_ROOT_MESSAGE,
} from '../fixtures/sanitized-acp-schedule-baton-incident';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';

const FIXTURE_FILE = path.resolve(
  import.meta.dir,
  '../fixtures/sanitized-acp-schedule-baton-incident.ts',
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

interface AcpLogEntry {
  pid: number;
  event: string;
  sessionId?: string;
  id?: string | number;
  gen1Id?: string | number;
  gen2Id?: string | number;
  round?: string;
  gapMs?: number;
  isSteer?: boolean;
  triggerMessageId?: string;
  preview?: string;
}

function readAcpEvents(logFile: string): AcpLogEntry[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpLogEntry);
}

describe('Concurrent silent schedules ACP baton-inversion & coalesced followup replay E2E', () => {
  test('fixture passes zero-leak sanitization audit and catches injected leak counterexamples', () => {
    const source = fs.readFileSync(FIXTURE_FILE, 'utf8');
    expect(auditSanitizedScheduleBatonFixture(source)).toEqual([]);

    expect(SANITIZED_INCIDENT_PROFILE.observedBatonInversionMisKills).toBe(10);
    expect(SANITIZED_INCIDENT_PROFILE.observedWarmCollisions).toBe(22);
    expect(SANITIZED_INCIDENT_PROFILE.observedCoalesced400Drops).toBe(22);

    const probeLeakText = [
      'https://bub' + 'ai.app/channels/1c027dad-302c-4641-b215-9a8299306195',
      'direct-antigravity-' + '36b01a71-21d6-48c3-86a2-cc504d5c45ba',
      'acp-server-' + '20261231_021946-5718.log',
      '~/' + '.bubai/bridge.log',
      '/Users/' + 'alice/Projects/internal-app',
      'http://10.' + '24.8.12:4000',
      'https://corp.' + 'feishuapp.com/open',
    ].join('\n');
    const findings = auditSanitizedScheduleBatonFixture(probeLeakText);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has('prod_origin_url')).toBe(true);
    expect(rules.has('real_uuid_v4')).toBe(true);
    expect(rules.has('direct_prod_agent_uuid')).toBe(true);
    expect(rules.has('acp_server_timestamped_log')).toBe(true);
    expect(rules.has('real_local_state_dir')).toBe(true);
    expect(rules.has('real_user_home_path')).toBe(true);
    expect(rules.has('private_rfc1918_10_ip')).toBe(true);
    expect(rules.has('internal_corp_domain')).toBe(true);
  });

  test(
    'replays cold-start silent schedule coalesce (0 HTTP 400 drops), 2x warm-pool ACP baton-inversion races (0 mis-kills / 0 session/close / same PID), and 3 security & visibility counterexamples',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-acp-sched-baton-'));
      const workDir = path.join(dir, 'demo-workspace');
      fs.mkdirSync(workDir, { recursive: true });

      const acpLogFile = path.join(dir, 'acp-events.jsonl');
      const coldInitHoldFile = path.join(dir, 'cold-init-hold.flag');
      const coldInitEnteredFile = path.join(dir, 'cold-init-entered.flag');
      const warmInvertModeFile = path.join(dir, 'warm-invert-mode.flag');
      const warmGen1ReadyFile = path.join(dir, 'warm-gen1-ready.flag');
      const fakeAgyBin = path.join(dir, 'fake-agy-acp');

      // Protocol-faithful Antigravity ACP (`agy acp --stdio`) mock reproducing both
      // exact server behaviors observed in the Dec 30–31 production logs:
      // 1. Cold-start `session/new` initialization delay while concurrent schedule B arrives
      //    (steering window not open yet -> Bridge routes to Single-Inbox Coalesce).
      // 2. Warm-pool concurrent `session/prompt` baton inversion:
      //    gen 2 resolves FIRST with empty `end_turn` (0 prose chunks), while gen 1 holds
      //    the baton, streams thought + prose 100ms later, and resolves `end_turn`.
      // 3. Genuine single-prompt empty reply counterexample (`FORCE_GENUINE_EMPTY_REPLY`).
      const acpScript = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');

const logFile = ${JSON.stringify(acpLogFile)};
const coldHoldFile = ${JSON.stringify(coldInitHoldFile)};
const coldEnteredFile = ${JSON.stringify(coldInitEnteredFile)};
const warmInvertFile = ${JSON.stringify(warmInvertModeFile)};
const warmGen1ReadyFile = ${JSON.stringify(warmGen1ReadyFile)};

const REPLY_A = ${JSON.stringify(SANITIZED_SILENT_PATROL_REPLY_A)};
const REPLY_B = ${JSON.stringify(SANITIZED_SILENT_PATROL_REPLY_B)};
const REPLY_BATON = ${JSON.stringify(SANITIZED_SILENT_BATON_COMBINED_REPLY)};
const REPLY_HUMAN = ${JSON.stringify(SANITIZED_HUMAN_VISIBLE_REPLY_MD)};

const log = (obj) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...obj }) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let sidSeq = 0;
let activeWarmGen1 = null;

function extractTriggerMessageId(text) {
  const coalescedMatch = text.match(/<coalesced_messages>\\n([\\s\\S]*?)\\n<\\/coalesced_messages>/);
  if (coalescedMatch) {
    try {
      const items = JSON.parse(coalescedMatch[1]);
      if (Array.isArray(items) && items.length > 0 && typeof items[items.length - 1]?.id === 'string') {
        return items[items.length - 1].id;
      }
    } catch {
      // fall through to inline msg= pattern
    }
  }
  const matches = [...text.matchAll(/\\bmsg=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\b/gi)];
  return matches.length > 0 ? matches[matches.length - 1][1] : undefined;
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === 'session/close') {
    log({ event: 'session_close', sessionId: msg.params?.sessionId });
    return;
  }
  if (msg.method === 'session/cancel') {
    log({ event: 'session_cancel', sessionId: msg.params?.sessionId });
    return;
  }
  if (msg.method === 'initialize') {
    log({ event: 'initialize' });
    return send({
      id: msg.id,
      result: { protocolVersion: 1, serverInfo: { name: 'fake-agy-acp' } },
    });
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    sidSeq += 1;
    const sessionId = msg.params?.sessionId || ('acp-sess-' + process.pid + '-' + sidSeq);
    const finishSessionOpen = () => {
      log({ event: msg.method === 'session/resume' ? 'session_resume' : 'session_new', sessionId });
      send({
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            { id: 'mode', options: [{ value: 'plan' }, { value: 'accept-edits' }, { value: 'auto' }] },
          ],
        },
      });
    };
    if (fs.existsSync(coldHoldFile)) {
      fs.writeFileSync(coldEnteredFile, JSON.stringify({ pid: process.pid, sessionId, at: Date.now() }));
      const waitRelease = () => {
        if (!fs.existsSync(coldHoldFile)) {
          finishSessionOpen();
          return;
        }
        setTimeout(waitRelease, 20);
      };
      waitRelease();
      return;
    }
    finishSessionOpen();
    return;
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const text = (msg.params?.prompt || []).map((p) => p.text || '').join('');
    const latestText = text.split('</quoted_channel_history>').pop() || text;
    const triggerMessageId = extractTriggerMessageId(latestText);
    const isSteer = Boolean(activeWarmGen1);

    log({
      event: 'prompt',
      sessionId,
      id: msg.id,
      isSteer,
      triggerMessageId,
      preview: latestText.slice(-240),
    });

    // Counterexample 3: single prompt genuinely returning empty end_turn (no concurrent steer)
    if (latestText.includes('FORCE_GENUINE_EMPTY_REPLY')) {
      send({
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 0, totalTokens: 80 } },
      });
      return;
    }

    // Phase 2: Warm-pool concurrent prompt baton inversion!
    if (fs.existsSync(warmInvertFile)) {
      const round = fs.readFileSync(warmInvertFile, 'utf8').trim() || 'warm';
      if (!activeWarmGen1) {
        const gen1 = {
          id: msg.id,
          sessionId,
          round,
          receivedAt: Date.now(),
          inverted: false,
          timer: null,
        };
        activeWarmGen1 = gen1;
        fs.writeFileSync(warmGen1ReadyFile, JSON.stringify({ pid: process.pid, round, gen1Id: msg.id }));
        // Safety fallback if steer doesn't arrive within 4s (should never trigger in test)
        gen1.timer = setTimeout(() => {
          if (activeWarmGen1 === gen1 && !gen1.inverted) {
            activeWarmGen1 = null;
            send({
              method: 'session/update',
              params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPLY_A } } },
            });
            send({
              id: gen1.id,
              result: { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } },
            });
          }
        }, 4000);
        return;
      }

      // Gen 2 arrived while Gen 1 is in flight!
      // Reproduce exact Go goroutine baton inversion:
      // 1) Resolve Gen 2 FIRST with empty end_turn (0 prose chunks).
      // 2) Keep Gen 1 alive for 100ms (past 40ms earlyCheck), stream thought + prose, then resolve Gen 1.
      const gen1 = activeWarmGen1;
      gen1.inverted = true;
      if (gen1.timer) clearTimeout(gen1.timer);
      const gapMs = Date.now() - gen1.receivedAt;
      log({
        event: 'baton_inverted',
        sessionId,
        round: gen1.round,
        gen1Id: gen1.id,
        gen2Id: msg.id,
        gapMs,
      });

      send({
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 0, totalTokens: 120 } },
      });

      setTimeout(() => {
        if (activeWarmGen1 === gen1) activeWarmGen1 = null;
        send({
          method: 'session/update',
          params: {
            sessionId: gen1.sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Checking both milestone boards after baton handoff...' },
            },
          },
        });
        send({
          method: 'session/update',
          params: {
            sessionId: gen1.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: REPLY_BATON },
            },
          },
        });
        send({
          id: gen1.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 640, outputTokens: 48, totalTokens: 688 } },
        });
      }, 100);
      return;
    }

    // Normal sequential execution (Phase 1 cold start + coalesced follow-up + Phase 3 mixed visible follow-up)
    const reply = latestText.includes('排队进度')
      ? REPLY_HUMAN
      : latestText.includes('SILENT_PATROL_TASK_B')
        ? REPLY_B
        : REPLY_A;
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      },
    });
    send({
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 320, outputTokens: 36, totalTokens: 356 } },
    });
  }
});
`;
      fs.writeFileSync(fakeAgyBin, acpScript, { mode: 0o700 });

      const port = freePort();
      const serverUrl = `http://127.0.0.1:${port}`;
      const uploadDir = path.join(dir, 'uploads');
      const serverEnv = buildHermeticEnv({
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATABASE_URL: '',
        DATA_DIR: dir,
        UPLOAD_DIR: uploadDir,
        BOTMUX_DISABLED: 'true',
        BUBAI_ASYNC_PUSH: '1',
        BUBAI_SCHEDULE_MIN_INTERVAL_SEC: '1',
        BUBAI_AUTH_REQUIRED: 'true',
        BETTER_AUTH_URL: serverUrl,
        BETTER_AUTH_SECRET: 'acp-schedule-baton-replay-e2e-secret-40c',
        NODE_ENV: 'test',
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
        stdout: Bun.file(path.join(dir, 'server.log')),
        stderr: Bun.file(path.join(dir, 'server.stderr')),
      });

      const capturedBridgeErrors: string[] = [];
      const origConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        if (
          line.includes('bridge.coalesced_followup_dropped') ||
          line.includes('bridge.coalesced_followup_failed') ||
          line.includes('bridge.turn_failed')
        ) {
          capturedBridgeErrors.push(line);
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
          'release-ops-owner@example.test',
          'ReleaseOperator',
          'Password123!',
          () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'),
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
          body: JSON.stringify({ name: 'Release Ops Org', slug: 'release-ops-org' }),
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
        const otherChannel = (
          await owner.createChannel({ name: SANITIZED_OTHER_CHANNEL_NAME, createdByUserId: userId })
        ).channel;

        const leadReg = await owner.provisionAgent({
          externalId: SANITIZED_BOT_EXTERNAL_ID,
          name: SANITIZED_BOT_NAME,
          description: 'Sanitized release patrol lead bot (Antigravity ACP)',
          channelId: channel.id,
          issueKey: true,
        });
        expect(leadReg.apiKey).toBeTruthy();
        await owner.addChannelMember(otherChannel.id, { agentId: leadReg.agent.id });
        const bot = new BubaiClient({ baseUrl: serverUrl, token: leadReg.apiKey! });

        const readyAgentIds = new Set<string>();
        bridge = await startDirectBridge(
          {
            stateDir: path.join(dir, 'bridge-state'),
            serverUrl,
            token: token!,
            limiter: new TurnLimiter(6),
            onReady: (info) => {
              for (const id of info.agentIds ?? []) readyAgentIds.add(id);
            },
          },
          [
            {
              externalId: SANITIZED_BOT_EXTERNAL_ID,
              name: SANITIZED_BOT_NAME,
              cliId: 'antigravity',
              executable: fakeAgyBin,
              workingDir: workDir,
              permissionMode: 'full-access',
              turnMode: 'parallel',
              concurrency: 4,
              gatewayToken: leadReg.apiKey!,
            },
          ],
        );
        await until(() => readyAgentIds.size >= 1, 'direct bridge connected', 15_000);

        const workingEvents: Array<{ turnId: string; channelId: string; threadId?: string | null }> = [];
        let wsOpen = false;
        ws = owner.connectWebSocket({
          userId,
          onStateChange: (s) => {
            if (s === 'open') wsOpen = true;
          },
          onEvent: (event) => {
            const evt = event as unknown as {
              type?: string;
              payload?: { turnId?: string; channelId?: string; threadId?: string | null };
            };
            if (evt.type === 'agent.working' && evt.payload?.turnId && evt.payload?.channelId) {
              workingEvents.push({
                turnId: evt.payload.turnId,
                channelId: evt.payload.channelId,
                threadId: evt.payload.threadId,
              });
            }
          },
        });
        await until(() => wsOpen, 'owner websocket open');

        // Seed thread 1 (no bot mention -> thread ACP slot starts 100% cold)
        const thread1RootId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: thread1RootId,
            channelId: channel.id,
            senderId: userId,
            content: SANITIZED_THREAD_ROOT_MESSAGE,
          },
        });
        await until(async () => {
          const msgs = (await owner.getChannelMessages(channel.id, userId)).messages;
          return msgs.some((m) => m.id === thread1RootId);
        }, 'thread 1 root persisted');

        const contextNoteId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: contextNoteId,
            channelId: channel.id,
            threadId: thread1RootId,
            senderId: userId,
            content: SANITIZED_THREAD_CONTEXT_NOTE,
          },
        });
        await until(async () => {
          const msgs = (await owner.getThread(channel.id, thread1RootId)).replies;
          return msgs.some((m) => m.id === contextNoteId);
        }, 'thread 1 context note persisted');

        // Register two 600s silent schedules on the SAME thread (exact incident shape)
        const schedA = (
          await owner.createChannelSchedule(channel.id, {
            botId: leadReg.agent.id,
            threadId: thread1RootId,
            title: SANITIZED_SCHEDULE_A_TITLE,
            prompt: SANITIZED_SCHEDULE_A_PROMPT,
            scheduleKind: 'interval',
            intervalSec: SANITIZED_INCIDENT_PROFILE.scheduleIntervalSec,
            silent: true,
          })
        ).schedule;
        const schedB = (
          await owner.createChannelSchedule(channel.id, {
            botId: leadReg.agent.id,
            threadId: thread1RootId,
            title: SANITIZED_SCHEDULE_B_TITLE,
            prompt: SANITIZED_SCHEDULE_B_PROMPT,
            scheduleKind: 'interval',
            intervalSec: SANITIZED_INCIDENT_PROFILE.scheduleIntervalSec,
            silent: true,
          })
        ).schedule;

        const waitRunCompleted = async (scheduleId: string, runId: string, label: string): Promise<AgentScheduleRun> =>
          until(async () => {
            const { runs } = await owner.listScheduleRuns(scheduleId);
            const run = runs.find((r) => r.id === runId);
            return run && run.status !== 'running' ? run : undefined;
          }, label, 20_000);

        // =========================================================================
        // PHASE 1: Cold-start dual silent schedule collision -> Single-Inbox Coalesce
        // Replays the 22x HTTP 400 `bridge.coalesced_followup_dropped` incident.
        // =========================================================================
        fs.writeFileSync(coldInitHoldFile, 'phase1');
        const p1A = await owner.runScheduleNow(schedA.id);
        expect(p1A.status).toBe('dispatched');
        expect(p1A.runId).toBeTruthy();

        // Wait until fake-agy-acp is mid-session/new (steeringOpen is still false)
        await until(() => fs.existsSync(coldInitEnteredFile), 'phase 1 cold session/new entered');
        const coldInfo = JSON.parse(fs.readFileSync(coldInitEnteredFile, 'utf8')) as {
          pid: number;
          sessionId: string;
        };
        const warmPid = coldInfo.pid;

        // Dispatch Schedule B while Schedule A is still initializing -> must coalesce cleanly
        const p1B = await owner.runScheduleNow(schedB.id);
        expect(p1B.status).toBe('dispatched');
        expect(p1B.runId).toBeTruthy();
        expect(p1B.turnId).toBeTruthy();

        // Wait until Schedule B's redundant turn is absorbed into Single-Inbox Coalesce
        const p1BRun = await waitRunCompleted(schedB.id, p1B.runId!, 'phase 1 schedule B absorbed');
        expect(p1BRun.status).toBe('completed');

        // Release cold session/new so Schedule A completes and Bridge launches coalesced follow-up for B
        fs.rmSync(coldInitHoldFile, { force: true });
        const p1ARun = await waitRunCompleted(schedA.id, p1A.runId!, 'phase 1 schedule A completed');
        expect(p1ARun.status).toBe('completed');

        // Wait for the coalesced follow-up prompt (containing SILENT_PATROL_TASK_B) to run on warmPid
        const p1CoalescedPrompt = await until(() => {
          const events = readAcpEvents(acpLogFile);
          return events.find(
            (e) =>
              e.event === 'prompt' &&
              e.pid === warmPid &&
              typeof e.preview === 'string' &&
              e.preview.includes('SILENT_PATROL_TASK_B'),
          );
        }, 'phase 1 coalesced silent followup executed on warm ACP process');
        expect(p1CoalescedPrompt.triggerMessageId).toBeTruthy();

        // Give settlement a short beat to finish writing silent async_agent_turns state
        await Bun.sleep(250);

        expect(
          capturedBridgeErrors.filter((line) => line.includes('coalesced_followup_dropped')),
        ).toEqual([]);
        expect(workingEvents.filter((e) => e.threadId === thread1RootId)).toEqual([]);

        const thread1AfterPhase1 = (await owner.getThread(channel.id, thread1RootId)).replies;
        expect(thread1AfterPhase1.map((m) => m.id)).toEqual([contextNoteId]);
        expect(thread1AfterPhase1.filter((m) => m.senderRole === 'agent')).toEqual([]);

        // =========================================================================
        // PHASE 2: Warm-pool sub-millisecond dual-schedule collision (2 rounds)
        // Replays the 10x `Antigravity ACP returned no final reply` + `session/close` mis-kill.
        // =========================================================================

        // Warm Round 1 (deterministic gen-1-ready -> concurrent gen-2 steer -> inverted resolution)
        fs.rmSync(warmGen1ReadyFile, { force: true });
        fs.writeFileSync(warmInvertModeFile, 'round-1');
        const p2r1A = await owner.runScheduleNow(schedA.id);
        expect(p2r1A.status).toBe('dispatched');
        await until(() => fs.existsSync(warmGen1ReadyFile), 'phase 2 round-1 gen1 live in warm ACP');
        const r1Ready = JSON.parse(fs.readFileSync(warmGen1ReadyFile, 'utf8')) as { pid: number };
        expect(r1Ready.pid).toBe(warmPid);

        const p2r1B = await owner.runScheduleNow(schedB.id);
        expect(p2r1B.status).toBe('dispatched');

        const [p2r1ARun, p2r1BRun] = await Promise.all([
          waitRunCompleted(schedA.id, p2r1A.runId!, 'phase 2 round-1 schedule A settled'),
          waitRunCompleted(schedB.id, p2r1B.runId!, 'phase 2 round-1 schedule B settled'),
        ]);
        expect(p2r1ARun.status).toBe('completed');
        expect(p2r1BRun.status).toBe('completed');

        // Warm Round 2 (2nd consecutive baton inversion proving warmPid survived Round 1 cleanly)
        fs.rmSync(warmGen1ReadyFile, { force: true });
        fs.writeFileSync(warmInvertModeFile, 'round-2');
        const p2r2A = await owner.runScheduleNow(schedA.id);
        expect(p2r2A.status).toBe('dispatched');
        await until(() => fs.existsSync(warmGen1ReadyFile), 'phase 2 round-2 gen1 live in warm ACP');
        const r2Ready = JSON.parse(fs.readFileSync(warmGen1ReadyFile, 'utf8')) as { pid: number };
        expect(r2Ready.pid).toBe(warmPid);

        const p2r2B = await owner.runScheduleNow(schedB.id);
        expect(p2r2B.status).toBe('dispatched');

        const [p2r2ARun, p2r2BRun] = await Promise.all([
          waitRunCompleted(schedA.id, p2r2A.runId!, 'phase 2 round-2 schedule A settled'),
          waitRunCompleted(schedB.id, p2r2B.runId!, 'phase 2 round-2 schedule B settled'),
        ]);
        expect(p2r2ARun.status).toBe('completed');
        expect(p2r2BRun.status).toBe('completed');
        fs.rmSync(warmInvertModeFile, { force: true });

        // Warm Round 3 (uncontrolled simultaneous Promise.all mirroring same-tick pollDueSchedules:
        // regardless of whether microsecond timing hits Live Steer or Single-Inbox Coalesce,
        // both runs MUST settle cleanly on the same warmPid with 0 errors and 0 visible spam!)
        const [p2r3A, p2r3B] = await Promise.all([
          owner.runScheduleNow(schedA.id),
          owner.runScheduleNow(schedB.id),
        ]);
        expect(p2r3A.status).toBe('dispatched');
        expect(p2r3B.status).toBe('dispatched');
        const [p2r3ARun, p2r3BRun] = await Promise.all([
          waitRunCompleted(schedA.id, p2r3A.runId!, 'phase 2 round-3 simultaneous schedule A settled'),
          waitRunCompleted(schedB.id, p2r3B.runId!, 'phase 2 round-3 simultaneous schedule B settled'),
        ]);
        expect(p2r3ARun.status).toBe('completed');
        expect(p2r3BRun.status).toBe('completed');

        await Bun.sleep(200);
        const eventsAfterPhase2 = readAcpEvents(acpLogFile);
        const batonInversions = eventsAfterPhase2.filter((e) => e.event === 'baton_inverted');
        expect(batonInversions.map((e) => e.round)).toEqual(['round-1', 'round-2']);
        // Exact invariant: ZERO session/close mis-kills, and ALL Phase 1 + 2 prompts stayed on warmPid!
        expect(eventsAfterPhase2.filter((e) => e.event === 'session_close')).toEqual([]);
        const phase12PromptPids = new Set(
          eventsAfterPhase2.filter((e) => e.event === 'prompt').map((e) => e.pid),
        );
        expect([...phase12PromptPids]).toEqual([warmPid]);

        const thread1AfterPhase2 = (await owner.getThread(channel.id, thread1RootId)).replies;
        expect(
          thread1AfterPhase2.some((m) =>
            (m.content || '').includes('Antigravity ACP returned no final reply'),
          ),
        ).toBe(false);
        expect(thread1AfterPhase2.map((m) => m.id)).toEqual([contextNoteId]);
        expect(thread1AfterPhase2.filter((m) => m.senderRole === 'agent')).toEqual([]);
        expect(capturedBridgeErrors).toEqual([]);

        // =========================================================================
        // PHASE 3: Three Mandatory Counterexamples
        // =========================================================================

        // Counterexample 1: Mixed Silent Schedule + Human Reply in Single-Inbox Coalesce
        // MUST drop `silent` and post a visible reply bubble in the thread!
        const thread2RootId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: thread2RootId,
            channelId: channel.id,
            senderId: userId,
            content: SANITIZED_SECOND_THREAD_ROOT_MESSAGE,
          },
        });
        await until(async () => {
          const msgs = (await owner.getChannelMessages(channel.id, userId)).messages;
          return msgs.some((m) => m.id === thread2RootId);
        }, 'thread 2 root persisted');

        const schedC = (
          await owner.createChannelSchedule(channel.id, {
            botId: leadReg.agent.id,
            threadId: thread2RootId,
            title: '静默巡检 C（混入人类追问对照）',
            prompt: SANITIZED_SCHEDULE_A_PROMPT,
            scheduleKind: 'interval',
            intervalSec: 3600,
            silent: true,
          })
        ).schedule;
        const schedD = (
          await owner.createChannelSchedule(channel.id, {
            botId: leadReg.agent.id,
            threadId: thread2RootId,
            title: '静默巡检 D（与人类追问同批合并）',
            prompt: SANITIZED_SCHEDULE_B_PROMPT,
            scheduleKind: 'interval',
            intervalSec: 3600,
            silent: true,
          })
        ).schedule;

        fs.rmSync(coldInitEnteredFile, { force: true });
        fs.writeFileSync(coldInitHoldFile, 'phase3-mixed');
        const p3C = await owner.runScheduleNow(schedC.id);
        expect(p3C.status).toBe('dispatched');
        await until(() => fs.existsSync(coldInitEnteredFile), 'phase 3 thread 2 cold session/new entered');

        // While thread 2 is initializing (steeringOpen: false), send BOTH silent schedule D
        // AND a real human follow-up question so they coalesce into one follow-up turn.
        const p3D = await owner.runScheduleNow(schedD.id);
        expect(p3D.status).toBe('dispatched');
        const humanCheckinId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: humanCheckinId,
            channelId: channel.id,
            threadId: thread2RootId,
            senderId: userId,
            content: `@${SANITIZED_BOT_NAME} ${SANITIZED_HUMAN_CHECKIN_QUERY}`,
          },
        });

        await waitRunCompleted(schedD.id, p3D.runId!, 'phase 3 schedule D absorbed');
        await until(async () => {
          const msgs = (await owner.getThread(channel.id, thread2RootId)).replies;
          return msgs.some((m) => m.id === humanCheckinId);
        }, 'human checkin persisted');
        // Allow bridge busy-admission chain to absorb the human message before releasing init
        await Bun.sleep(250);

        fs.rmSync(coldInitHoldFile, { force: true });
        const p3CRun = await waitRunCompleted(schedC.id, p3C.runId!, 'phase 3 schedule C completed');
        expect(p3CRun.status).toBe('completed');

        const visibleMixedReply = await until(async () => {
          const msgs = (await owner.getThread(channel.id, thread2RootId)).replies;
          return msgs.find(
            (m) =>
              m.senderRole === 'agent' &&
              m.senderId === leadReg.agent.id &&
              (m.content || '').includes('人类追问可见回执'),
          );
        }, 'mixed silent-schedule + human coalesced followup posted visible reply', 25_000);
        expect(visibleMixedReply.content).toContain(SANITIZED_HUMAN_VISIBLE_REPLY_MD);
        expect(workingEvents.some((e) => e.threadId === thread2RootId)).toBe(true);

        // Counterexample 2: Forged synthetic UUID & cross-channel schedule turn MUST reject with 400
        let forgedStatus = 0;
        try {
          await bot.createBotFollowupTurn({
            botId: leadReg.agent.id,
            channelId: channel.id,
            threadId: thread1RootId,
            triggerMessageIds: [crypto.randomUUID()],
            absorbedTurnIds: [p1B.turnId!],
          });
        } catch (err) {
          forgedStatus = (err as { status?: number }).status ?? 0;
        }
        expect(forgedStatus).toBe(400);

        let crossChannelStatus = 0;
        try {
          await bot.createBotFollowupTurn({
            botId: leadReg.agent.id,
            channelId: otherChannel.id,
            threadId: null,
            triggerMessageIds: [p1CoalescedPrompt.triggerMessageId!],
            absorbedTurnIds: [p1B.turnId!],
          });
        } catch (err) {
          crossChannelStatus = (err as { status?: number }).status ?? 0;
        }
        expect(crossChannelStatus).toBe(400);

        // Counterexample 3: Single-prompt genuine empty reply (no concurrent baton)
        // MUST still fail visibly with `Antigravity ACP returned no final reply`!
        const emptyProbeId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: emptyProbeId,
            channelId: channel.id,
            threadId: thread2RootId,
            senderId: userId,
            content: `@${SANITIZED_BOT_NAME} ${SANITIZED_GENUINE_EMPTY_REPLY_QUERY}`,
          },
        });
        const genuineEmptyErrMsg = await until(async () => {
          const msgs = (await owner.getThread(channel.id, thread2RootId)).replies;
          return msgs.find(
            (m) =>
              m.senderRole === 'agent' &&
              m.senderId === leadReg.agent.id &&
              (m.content || '').includes('Antigravity ACP returned no final reply'),
          );
        }, 'single-prompt genuine empty reply still surfaces visible failure', 20_000);
        expect(genuineEmptyErrMsg.card?.status).toBe('failed');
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
