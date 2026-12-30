import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnLimiter } from '../../packages/bot-adapters/src/core/process/index';
import { startDirectBridge } from '../../packages/bot-adapters/src/runtimes/cli/provider';
import { BubaiClient } from '../../packages/chat-client/src';
import {
  auditSanitizedBusyThreadFixture,
  SANITIZED_DOC_COMMENT_READONLY_LIKE_FOLLOWUP,
  SANITIZED_EXPLICIT_RO_PREFIX_FOLLOWUP,
  SANITIZED_EXTERNAL_URL_FOLLOWUP,
  SANITIZED_HOST_BUSY_QUERY,
  SANITIZED_HOST_BUSY_REPLY_MD,
  SANITIZED_LONG_SHELL_STEPS,
  SANITIZED_LONG_THOUGHT_HEADLINE,
  SANITIZED_PHASE2_COMBINED_REPLY_MD,
  SANITIZED_STEERED_FOLLOWUP_REPLY_MD,
  SANITIZED_THREAD_PRIOR_ALERT_MD,
  SANITIZED_THREAD_ROOT_MESSAGE,
  SANITIZED_WHEN_INTRODUCED_FOLLOWUP,
} from '../fixtures/sanitized-busy-thread-incident';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import {
  applyBrowserLocale,
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  chromeLangArg,
  CdpSession,
  findChromeBinary,
} from './browser-cdp';
import { freePort } from './local-services';

const ROOT = path.resolve(import.meta.dir, '../..');
const WEB_DIST = path.join(ROOT, 'apps/web/dist');
const FIXTURE_FILE = path.resolve(
  import.meta.dir,
  '../fixtures/sanitized-busy-thread-incident.ts',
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
  pollMs = 60,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(pollMs);
  }
  throw new Error('Timed out waiting for: ' + label);
}

describe('Busy-thread Live Steer (no read-only sidecar) & Progress Card incident replay E2E', () => {
  test('fixture passes zero-leak sanitization audit and catches injected leak counterexamples', () => {
    const source = fs.readFileSync(FIXTURE_FILE, 'utf8');
    expect(auditSanitizedBusyThreadFixture(source)).toEqual([]);

    expect(SANITIZED_LONG_THOUGHT_HEADLINE.length).toBeGreaterThan(140);
    expect(SANITIZED_LONG_SHELL_STEPS.length).toBe(4);
    for (const step of SANITIZED_LONG_SHELL_STEPS) {
      expect(step.command.length).toBeGreaterThan(64);
    }

    const probeLeakText = [
      'http://10.' + '37.112.91:4000/channel/28517d33-5558-4a1f-a8f1-71a2f9225e53',
      'https://corp.' + 'feishuapp.com/app/app_real999',
      '/Users/' + 'alice/Projects/secret-repo',
      'UID 246741515900071',
      '~/.bubai' + '-dev/bridge.log',
    ].join('\n');
    const findings = auditSanitizedBusyThreadFixture(probeLeakText);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has('private_rfc1918_10_ip')).toBe(true);
    expect(rules.has('real_uuid_v4')).toBe(true);
    expect(rules.has('internal_feishuapp_domain')).toBe(true);
    expect(rules.has('real_user_home_path')).toBe(true);
    expect(rules.has('long_opaque_numeric_id')).toBe(true);
    expect(rules.has('real_local_state_dir')).toBe(true);
  });

  test(
    'busy-thread follow-ups ("看看/有没有？", external URL, "啥时候引入的？", "/ro ...") NEVER downgrade to read-only sidecar; route via Live Steer with full host permissions and render cleanly in Chrome',
    async () => {
      if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
        throw new Error(
          `Missing built web bundle at ${WEB_DIST}; run pnpm --filter @bubai/web build first`,
        );
      }
      const chromeBinary = findChromeBinary();
      if (!chromeBinary) {
        throw new Error('Chrome binary not found; set CHROME_PATH');
      }

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-busy-thread-replay-'));
      const workDir = path.join(dir, 'demo-workspace');
      fs.mkdirSync(workDir, { recursive: true });

      const acpLogFile = path.join(dir, 'acp-events.jsonl');
      const hostGate1File = path.join(dir, 'host-gate-1.flag');
      const hostReady1File = path.join(dir, 'host-ready-1.flag');
      const hostGate2File = path.join(dir, 'host-gate-2.flag');
      const hostReady2File = path.join(dir, 'host-ready-2.flag');
      const fakeAgyBin = path.join(dir, 'fake-agy-acp');

      // Protocol-faithful Antigravity ACP mock:
      // - Records every spawn argv, applied mode (plan/accept-edits/auto), and permission decision.
      // - During steered host follow-up, exercises `run_command` (`git log`) via `session/request_permission`
      //   to prove full host permissions remain intact (no read-only downgrade!).
      // - For natively read-only bot counterexample, exercises `run_command` and exits empty on denial.
      const acpScript = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const logFile = ${JSON.stringify(acpLogFile)};
const log = (obj) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv, ...obj }) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const LONG_THOUGHT = ${JSON.stringify(SANITIZED_LONG_THOUGHT_HEADLINE)};
const LONG_STEPS = ${JSON.stringify(SANITIZED_LONG_SHELL_STEPS)};
const HOST_REPLY = ${JSON.stringify(SANITIZED_HOST_BUSY_REPLY_MD)};
const STEERED_REPLY = ${JSON.stringify(SANITIZED_STEERED_FOLLOWUP_REPLY_MD)};
const PHASE2_REPLY = ${JSON.stringify(SANITIZED_PHASE2_COMBINED_REPLY_MD)};

let sidSeq = 0;
let appliedMode = null;
let permSeq = 0;
const pendingPerms = new Map();
let activeHostGate = null;
let activePhase = 0;
let steeredTexts = [];

function askPermission(sessionId, toolCall) {
  return new Promise((resolve) => {
    const id = 'perm-' + process.pid + '-' + (++permSeq);
    pendingPerms.set(id, resolve);
    send({
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingPerms.has(msg.id)) {
    const resolve = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    log({ event: 'initialize' });
    return send({ id: msg.id, result: { protocolVersion: 1, serverInfo: { name: 'fake-agy-acp' } } });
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
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'mode') appliedMode = msg.params.value;
    log({ event: 'set_mode', appliedMode });
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const text = (msg.params?.prompt || []).map((p) => p.text || '').join('');
    const latestText = text.split('</quoted_channel_history>').pop() || text;
    const hasSidecarBanner = text.includes('[只读旁路并行模式]');
    const isSteer = Boolean(activeHostGate);
    log({ event: 'prompt', hasSidecarBanner, isSteer, appliedMode, preview: latestText.slice(-260) });

    if (isSteer) {
      steeredTexts.push(text);
      const mySeq = steeredTexts.length;
      const waitSteer = async () => {
        if (fs.existsSync(activeHostGate)) {
          if (mySeq < steeredTexts.length) {
            // Baton handed off to newer steer prompt
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
          // Prove full host permissions work on the steered follow-up (git log is ALLOWED, never denied!)
          const gitPerm = await askPermission(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-steer-git-' + activePhase,
            name: 'run_command',
            kind: 'execute',
            title: 'git status --short && git log -n 5 --oneline',
            args: { CommandLine: 'git status --short && git log -n 5 --oneline' },
          });
          log({ event: 'steer_git_perm', phase: activePhase, optionId: gitPerm?.outcome?.optionId, appliedMode });
          const reply = activePhase === 1
            ? HOST_REPLY + '\\n\\n---\\n\\n' + STEERED_REPLY
            : 'HOST_PHASE2_DONE\\n\\n---\\n\\n' + PHASE2_REPLY;
          if (gitPerm?.outcome?.optionId === 'allow') {
            send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
          }
          activeHostGate = null;
          activePhase = 0;
          steeredTexts = [];
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(waitSteer, 20);
      };
      void waitSteer();
      return;
    }

    // Native read-only bot counterexample
    if (latestText.includes('NATIVE_RO_COMMAND_CHECK')) {
      const res = await askPermission(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-native-ro-cmd',
        name: 'run_command',
        kind: 'execute',
        title: 'bub chat history --scope channel --limit 10',
        args: { CommandLine: 'bub chat history --scope channel --limit 10' },
      });
      log({ event: 'native_ro_perm', optionId: res?.outcome?.optionId, appliedMode });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Host turn 1: busy turn with long thought + 4 long shell steps (Dec 29 & Dec 30 combined replay)
    if (latestText.includes('把文档里的架构图替换成飞书画板')) {
      send({
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: LONG_THOUGHT } } },
      });
      for (const s of LONG_STEPS) {
        send({
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: s.id,
              name: 'run_command',
              kind: 'execute',
              title: s.command,
              args: { CommandLine: s.command },
              rawInput: { CommandLine: s.command },
              status: 'completed',
            },
          },
        });
      }
      activePhase = 1;
      activeHostGate = ${JSON.stringify(hostGate1File)};
      fs.writeFileSync(${JSON.stringify(hostReady1File)}, String(process.pid));
      const wait1 = () => {
        if (fs.existsSync(${JSON.stringify(hostGate1File)})) {
          if (steeredTexts.length > 0) {
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
          activeHostGate = null;
          activePhase = 0;
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: HOST_REPLY } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(wait1, 20);
      };
      wait1();
      return;
    }

    // Host turn 2: busy turn while testing "啥时候引入的？" and explicit "/ro ..." follow-ups
    if (latestText.includes('HOST_PHASE2_BUSY')) {
      activePhase = 2;
      activeHostGate = ${JSON.stringify(hostGate2File)};
      fs.writeFileSync(${JSON.stringify(hostReady2File)}, String(process.pid));
      const wait2 = () => {
        if (fs.existsSync(${JSON.stringify(hostGate2File)})) {
          if (steeredTexts.length > 0) {
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
          activeHostGate = null;
          activePhase = 0;
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_PHASE2_DONE' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(wait2, 20);
      };
      wait2();
      return;
    }

    // Coalesced / direct host execution fallback
    const reply = latestText.includes('啥时候引入的') || latestText.includes('分支引用')
      ? PHASE2_REPLY
      : latestText.includes('apps.example.test/app/app_demo01') || latestText.includes('初步结论')
        ? STEERED_REPLY
        : 'GENERIC_HOST_OK';
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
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
        STATIC_DIR: WEB_DIST,
        BOTMUX_DISABLED: 'true',
        BUBAI_AUTH_REQUIRED: 'true',
        BETTER_AUTH_URL: serverUrl,
        BETTER_AUTH_SECRET: 'busy-thread-steer-replay-e2e-secret-40ch',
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

      let bridge: Awaited<ReturnType<typeof startDirectBridge>> | undefined;
      let ws: ReturnType<BubaiClient['connectWebSocket']> | undefined;
      let chromeProc: ReturnType<typeof Bun.spawn> | undefined;
      let page: CdpSession | undefined;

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
          'busy-thread-owner@example.test',
          'Operator',
          'Password123!',
          () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'),
        );
        expect(signup.status).toBe(200);
        const identity = (await signup.json()) as { token?: string; user: { id: string } };
        const token = signup.headers.get('set-auth-token') ?? identity.token;
        expect(token).toBeTruthy();
        const setCookies = signup.headers.getSetCookie();
        const userId = identity.user.id;

        const authHeaders = {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          Origin: serverUrl,
        };
        const createdOrg = await fetch(serverUrl + '/api/auth/organization/create', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'Busy Thread Org', slug: 'busy-thread-org' }),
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
          await owner.createChannel({ name: 'ops-busy-thread-replay', createdByUserId: userId })
        ).channel;

        const leadBotExtId = 'direct-antigravity-lead-replay';
        const roBotExtId = 'direct-antigravity-ro-replay';
        const leadReg = await owner.provisionAgent({
          externalId: leadBotExtId,
          name: 'Lead Ops Bot',
          description: 'Full-access ops bot',
          channelId: channel.id,
          issueKey: true,
        });
        const roReg = await owner.provisionAgent({
          externalId: roBotExtId,
          name: 'Strict RO Bot',
          description: 'Natively read-only bot counterexample',
          channelId: channel.id,
          issueKey: true,
        });
        expect(leadReg.apiKey).toBeTruthy();
        expect(roReg.apiKey).toBeTruthy();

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
              externalId: leadBotExtId,
              name: 'Lead Ops Bot',
              cliId: 'antigravity',
              executable: fakeAgyBin,
              workingDir: workDir,
              permissionMode: 'full-access',
              turnMode: 'parallel',
              concurrency: 4,
              gatewayToken: leadReg.apiKey!,
            },
            {
              externalId: roBotExtId,
              name: 'Strict RO Bot',
              cliId: 'antigravity',
              executable: fakeAgyBin,
              workingDir: workDir,
              permissionMode: 'read-only',
              turnMode: 'parallel',
              concurrency: 2,
              gatewayToken: roReg.apiKey!,
            },
          ],
        );
        await until(() => readyAgentIds.size >= 2, 'both direct bridge bots connected', 15_000);

        let wsOpen = false;
        ws = owner.connectWebSocket({
          userId,
          onStateChange: (s) => {
            if (s === 'open') wsOpen = true;
          },
          onEvent: () => {},
        });
        await until(() => wsOpen, 'ws open');

        // Seed sanitized thread root + prior ops alert
        const rootMsgId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: rootMsgId,
            channelId: channel.id,
            senderId: userId,
            content: SANITIZED_THREAD_ROOT_MESSAGE,
          },
        });
        await until(async () => {
          const msgs = (await owner.getChannelMessages(channel.id, userId)).messages;
          const root = msgs.find((m) => m.id === rootMsgId);
          return root && msgs.some((m) => m.card?.triggerMessageId === rootMsgId && m.card?.status === 'completed');
        }, 'root thread turn settled', 20_000);

        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_THREAD_PRIOR_ALERT_MD,
          },
        });

        // === SCENARIO 1: Host turn 1 busy -> Dec 30 "看看...有没有初步结论？" + external URL follow-up ===
        const host1TriggerId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: host1TriggerId,
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_HOST_BUSY_QUERY,
          },
        });
        await until(() => fs.existsSync(hostReady1File), 'host turn 1 active in ACP', 20_000);

        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_DOC_COMMENT_READONLY_LIKE_FOLLOWUP,
          },
        });
        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_EXTERNAL_URL_FOLLOWUP,
          },
        });

        // Wait for both follow-ups to live-steer directly into the busy host session
        await until(() => {
          const lines = fs.readFileSync(acpLogFile, 'utf8').trim().split('\n').filter(Boolean);
          const events = lines.map((l) => JSON.parse(l) as Record<string, any>);
          return events.filter((e) => e.event === 'prompt' && e.isSteer === true).length >= 2;
        }, 'Scenario 1 follow-ups live-steered into host session', 15_000);

        fs.writeFileSync(hostGate1File, 'release');

        const threadAfter1 = await until(async () => {
          const t = await owner.getThread(channel.id, rootMsgId);
          const replies = t.replies ?? [];
          const hasSteeredAnswer = replies.some(
            (m) =>
              m.card?.status === 'completed' &&
              (m.content || '').includes('fix_alpha_01') &&
              (m.content || '').includes('team_alpha_01'),
          );
          const hostDone = replies.some(
            (m) => m.card?.triggerMessageId === host1TriggerId && m.card?.status === 'completed',
          );
          return hasSteeredAnswer && hostDone ? replies : false;
        }, 'Scenario 1 host + live-steered follow-ups settled', 25_000);

        expect(threadAfter1.some((m) => m.card?.status === 'failed')).toBe(false);
        const host1CardMsg = threadAfter1.find((m) => m.card?.triggerMessageId === host1TriggerId)!;
        expect(host1CardMsg).toBeTruthy();

        // === SCENARIO 2: Host turn 2 busy -> "啥时候引入的？" + explicit "/ro ..." MUST STILL steer on host (ZERO sidecar!) ===
        const host2TriggerId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: host2TriggerId,
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: '@Lead Ops Bot HOST_PHASE2_BUSY 后台巡检任务',
          },
        });
        await until(() => fs.existsSync(hostReady2File), 'host turn 2 active in ACP', 20_000);

        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_WHEN_INTRODUCED_FOLLOWUP,
          },
        });
        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_EXPLICIT_RO_PREFIX_FOLLOWUP,
          },
        });

        await until(() => {
          const lines = fs.readFileSync(acpLogFile, 'utf8').trim().split('\n').filter(Boolean);
          const events = lines.map((l) => JSON.parse(l) as Record<string, any>);
          return events.filter((e) => e.event === 'prompt' && e.isSteer === true).length >= 4;
        }, 'Scenario 2 follow-ups (including /ro) live-steered into host session', 15_000);

        fs.writeFileSync(hostGate2File, 'release');

        const threadAfter2 = await until(async () => {
          const t = await owner.getThread(channel.id, rootMsgId);
          const replies = t.replies ?? [];
          const hasPhase2Answer = replies.some(
            (m) =>
              m.card?.status === 'completed' &&
              (m.content || '').includes('branch_demo_ok'),
          );
          const host2Done = replies.some(
            (m) => m.card?.triggerMessageId === host2TriggerId && m.card?.status === 'completed',
          );
          return hasPhase2Answer && host2Done ? replies : false;
        }, 'Scenario 2 host + steered follow-ups settled cleanly', 25_000);

        expect(threadAfter2.some((m) => m.card?.status === 'failed')).toBe(false);
        expect(
          threadAfter2.some((m) => (m.content || '').includes('Antigravity ACP returned no final reply')),
        ).toBe(false);

        // HARD REGRESSION INVARIANT: ZERO read-only sidecars, ZERO plan downgrades on Lead Ops Bot,
        // and git command permission was ALLOWED on every steered turn!
        const leadAcpEvents = fs
          .readFileSync(acpLogFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>);
        expect(leadAcpEvents.some((e) => e.hasSidecarBanner === true)).toBe(false);
        expect(leadAcpEvents.some((e) => e.appliedMode === 'plan')).toBe(false);
        expect(leadAcpEvents.some((e) => Array.isArray(e.argv) && e.argv.includes('--sandbox'))).toBe(false);
        const steerPerms = leadAcpEvents.filter((e) => e.event === 'steer_git_perm');
        expect(steerPerms.length).toBeGreaterThanOrEqual(2);
        for (const p of steerPerms) {
          expect(p.optionId).toBe('allow');
          expect(p.appliedMode).toBe('auto');
        }

        // === SCENARIO 3 (Counterexample): Natively read-only bot STILL enforces read-only and fails honestly ===
        const nativeRoTriggerId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: nativeRoTriggerId,
            channelId: channel.id,
            senderId: userId,
            content: '@Strict RO Bot NATIVE_RO_COMMAND_CHECK 执行命令',
          },
        });
        const nativeRoFailed = await until(async () => {
          const msgs = (await owner.getChannelMessages(channel.id, userId)).messages;
          return msgs.find(
            (m) => m.card?.triggerMessageId === nativeRoTriggerId && m.card?.status === 'failed',
          );
        }, 'Scenario 3 native read-only bot failed cleanly', 20_000);
        expect(nativeRoFailed.card?.status).toBe('failed');

        const allAcpEvents = fs
          .readFileSync(acpLogFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>);
        const nativePerm = allAcpEvents.find((e) => e.event === 'native_ro_perm');
        expect(nativePerm).toMatchObject({ optionId: 'deny', appliedMode: 'plan' });

        // === SCENARIO 4: Real Headless Chrome verification of thread replies & >64/>96 progress card ===
        const chromePort = freePort();
        const chromeUserData = path.join(dir, 'chrome-profile');
        fs.mkdirSync(chromeUserData, { recursive: true });
        chromeProc = Bun.spawn(
          [
            chromeBinary,
            '--headless=new',
            '--disable-gpu',
            '--no-first-run',
            '--no-sandbox',
            ...CHROME_NO_KEYCHAIN_ARGS,
            ...CHROME_HEADLESS_ISOLATION_ARGS,
            chromeLangArg('zh-CN'),
            '--window-size=1440,960',
            `--remote-debugging-port=${chromePort}`,
            `--user-data-dir=${chromeUserData}`,
            'about:blank',
          ],
          { stdout: 'ignore', stderr: 'ignore' },
        );
        page = await CdpSession.connect(chromePort);
        await applyBrowserLocale(page, 'zh-CN');
        await page.send('Page.enable');
        await page.send('Runtime.enable');

        for (const rawCookie of setCookies) {
          const pair = rawCookie.split(';')[0] ?? '';
          const eq = pair.indexOf('=');
          if (eq > 0) {
            await page.send('Network.setCookie', {
              url: serverUrl,
              name: pair.slice(0, eq).trim(),
              value: pair.slice(eq + 1).trim(),
              path: '/',
            });
          }
        }

        await page.send('Page.navigate', {
          url: `${serverUrl}/channel/${channel.id}`,
        });

        await until(
          async () => {
            return await page!.eval<boolean>(`(() => {
              const btn = document.querySelector('[data-message-id="${rootMsgId}"] [data-thread-summary][data-reply-connector]');
              if (!(btn instanceof HTMLElement)) return false;
              btn.scrollIntoView({ block: 'center', behavior: 'instant' });
              btn.click();
              return true;
            })()`);
          },
          'open sanitized thread drawer in headless Chrome',
          20_000,
        );

        const threadUiCheck = await until(
          async () => {
            return await page!.eval<{
              hasHost1: boolean;
              hasSteeredDocConclusion: boolean;
              hasSteeredExternalAccounts: boolean;
              hasPhase2Reply: boolean;
              threadHasNoFinalReplyError: boolean;
              mainHasNativeRoFailure: boolean;
            } | false>(`(() => {
              const threadContainer = document.querySelector('aside[aria-label="Thread"]');
              const row = threadContainer?.querySelector('[data-message-id="${host1CardMsg.id}"]');
              if (!threadContainer || !row) return false;
              const rowText = (row.innerText || '').trim();
              // Wait until full thread payload replaces the 280-char cached preview ("…")
              if (!rowText || rowText.endsWith('…')) return false;
              const threadText = (threadContainer.innerText || '');
              const nativeRoRow = document.querySelector('[data-message-id="${nativeRoFailed.id}"]');
              if (!threadText.includes('branch_demo_ok')) return false;
              return {
                hasHost1: true,
                hasSteeredDocConclusion: threadText.includes('fix_alpha_01'),
                hasSteeredExternalAccounts: threadText.includes('team_alpha_01'),
                hasPhase2Reply: threadText.includes('branch_demo_ok'),
                threadHasNoFinalReplyError: threadText.includes('Antigravity ACP returned no final reply'),
                mainHasNativeRoFailure: Boolean(nativeRoRow && (nativeRoRow.innerText || '').includes('Antigravity ACP returned no final reply')),
              };
            })()`);
          },
          'thread replies rendered in headless Chrome',
          30_000,
        );
        expect(threadUiCheck).toEqual({
          hasHost1: true,
          hasSteeredDocConclusion: true,
          hasSteeredExternalAccounts: true,
          hasPhase2Reply: true,
          threadHasNoFinalReplyError: false,
          mainHasNativeRoFailure: true,
        });

        const progressCheck = await until(
          async () => {
            return await page!.eval<{
              narrativeText: string;
              stepTexts: string[];
              expandedDetailText: string;
              cardOverflowPx: number;
              pageOverflowPx: number;
            } | false>(`(() => {
              const threadContainer = document.querySelector('aside[aria-label="Thread"]');
              const row = threadContainer?.querySelector('[data-message-id="${host1CardMsg.id}"]');
              if (!row) return false;
              const card = row.querySelector('[data-testid="agent-progress-card"]');
              if (!card) return false;
              const summaryBtn = card.querySelector('[data-testid="agent-progress-trace-toggle"]');
              if (summaryBtn instanceof HTMLElement && summaryBtn.getAttribute('aria-expanded') !== 'true') {
                summaryBtn.click();
                return false;
              }
              const detailsBtn = card.querySelector('[data-testid="agent-progress-details-toggle"]');
              if (detailsBtn instanceof HTMLElement && detailsBtn.getAttribute('aria-expanded') !== 'true') {
                detailsBtn.click();
                return false;
              }
              const trace = card.querySelector('[data-testid="agent-progress-trace"]');
              if (!trace) return false;
              const firstStepToggle = trace.querySelector('[data-testid="agent-progress-step-toggle"]');
              if (firstStepToggle instanceof HTMLElement && firstStepToggle.getAttribute('aria-expanded') !== 'true') {
                firstStepToggle.click();
                return false;
              }
              const detailBox = trace.querySelector('[data-testid="agent-progress-step-detail"]');
              const nar = card.querySelector('[data-testid="agent-progress-narrative-item"]');
              const stepItems = Array.from(trace.querySelectorAll('li'));
              if (!nar || stepItems.length < 4) return false;
              return {
                narrativeText: (nar.textContent || '').trim(),
                stepTexts: stepItems.map((el) => (el.textContent || '').trim()),
                expandedDetailText: detailBox ? (detailBox.textContent || '').trim() : '',
                cardOverflowPx: Math.max(0, card.scrollWidth - card.clientWidth),
                pageOverflowPx: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
              };
            })()`);
          },
          'expanded AgentProgressCard verified in headless Chrome',
          20_000,
        );

        expect(progressCheck.narrativeText).toContain('progress adapter truncation boundary');
        expect(progressCheck.narrativeText).toContain('before releasing the fix');
        const allStepsJoined = progressCheck.stepTexts.join('\n');
        expect(allStepsJoined).toContain('git fetch origin --quiet');
        expect(allStepsJoined).toContain('origin/main');
        expect(allStepsJoined).toContain('antigravity-acp.ts');
        expect(allStepsJoined).toContain('narrative.ts');
        expect(allStepsJoined).toContain('turn-send-ledger');
        if (progressCheck.expandedDetailText) {
          expect(progressCheck.expandedDetailText.length).toBeGreaterThan(64);
        }
        expect(progressCheck.cardOverflowPx).toBeLessThanOrEqual(1);
        expect(progressCheck.pageOverflowPx).toBeLessThanOrEqual(1);
      } finally {
        try {
          page?.close();
        } catch {
          // ignore
        }
        try {
          chromeProc?.kill();
        } catch {
          // ignore
        }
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
