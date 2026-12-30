import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnLimiter } from '../../packages/bot-adapters/src/core/process/index';
import { startDirectBridge } from '../../packages/bot-adapters/src/runtimes/cli/provider';
import { BubaiClient } from '../../packages/chat-client/src';
import {
  auditSanitizedSidecarIncidentFixture,
  SANITIZED_EXPLICIT_RO_SHELL_FALLBACK_QUERY,
  SANITIZED_EXPLICIT_RO_SHELL_FALLBACK_REPLY_MD,
  SANITIZED_EXPLICIT_RO_SKILL_QUERY,
  SANITIZED_EXPLICIT_RO_SKILL_REPLY_MD,
  SANITIZED_EXTERNAL_URL_FOLLOWUP_REPLY_MD,
  SANITIZED_EXTERNAL_URL_SEMI_WRITE_FOLLOWUP,
  SANITIZED_HOST_BUSY_QUERY,
  SANITIZED_HOST_BUSY_REPLY_MD,
  SANITIZED_LONG_SHELL_STEPS,
  SANITIZED_LONG_THOUGHT_HEADLINE,
  SANITIZED_THREAD_PRIOR_ALERT_MD,
  SANITIZED_THREAD_ROOT_MESSAGE,
} from '../fixtures/sanitized-sidecar-readonly-incident';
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
  '../fixtures/sanitized-sidecar-readonly-incident.ts',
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

describe('Sanitized Read-Only Sidecar & Progress Truncation incident replay E2E', () => {
  test('fixture passes zero-leak sanitization audit and catches injected leak counterexamples', () => {
    const source = fs.readFileSync(FIXTURE_FILE, 'utf8');
    expect(auditSanitizedSidecarIncidentFixture(source)).toEqual([]);

    // Structural fidelity to both Dec 29 & Dec 30 incidents
    expect(SANITIZED_LONG_THOUGHT_HEADLINE.length).toBeGreaterThan(140);
    expect(SANITIZED_LONG_SHELL_STEPS.length).toBe(4);
    for (const step of SANITIZED_LONG_SHELL_STEPS) {
      expect(step.command.length).toBeGreaterThan(64);
    }

    // Counterexample: deliberately injected sensitive patterns must be flagged by the auditor
    const probeLeakText = [
      'http://10.' + '37.112.91:4000/channel/28517d33-5558-4a1f-a8f1-71a2f9225e53',
      'https://corp.' + 'feishuapp.com/app/app_real999',
      '/Users/' + 'alice/Projects/secret-repo',
      'UID 246741515900071',
      '~/.bubai' + '-dev/bridge.log',
    ].join('\n');
    const findings = auditSanitizedSidecarIncidentFixture(probeLeakText);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has('private_rfc1918_10_ip')).toBe(true);
    expect(rules.has('real_uuid_v4')).toBe(true);
    expect(rules.has('internal_feishuapp_domain')).toBe(true);
    expect(rules.has('real_user_home_path')).toBe(true);
    expect(rules.has('long_opaque_numeric_id')).toBe(true);
    expect(rules.has('real_local_state_dir')).toBe(true);
  });

  test(
    'replays Dec 30 busy-thread sidecar incident and Dec 29 progress truncation end-to-end across PGlite API, Direct ACP bridge, and headless Chrome',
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

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-sidecar-replay-'));
      const fakeHome = path.join(dir, 'home');
      const workDir = path.join(fakeHome, 'projects', 'demo-workspace');
      const skillFile = path.join(fakeHome, '.agents', 'skills', 'demo-apps', 'SKILL.md');
      const gitPackedRefs = path.join(workDir, '.git', 'packed-refs');
      const sshKeyFile = path.join(fakeHome, '.ssh', 'id_rsa');
      const dotEnvFile = path.join(workDir, '.env');
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.mkdirSync(path.dirname(gitPackedRefs), { recursive: true });
      fs.mkdirSync(path.dirname(sshKeyFile), { recursive: true });
      fs.writeFileSync(skillFile, '# Demo Apps Skill\nRead-only instructions.\n');
      fs.writeFileSync(gitPackedRefs, '# pack-refs with: peeled fully-peeled sorted\n');
      fs.writeFileSync(sshKeyFile, '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE\n');
      fs.writeFileSync(dotEnvFile, 'API_SECRET=demo-secret-value\n');

      const acpLogFile = path.join(dir, 'acp-events.jsonl');
      const hostGate1File = path.join(dir, 'host-gate-1.flag');
      const hostReady1File = path.join(dir, 'host-ready-1.flag');
      const hostGate2File = path.join(dir, 'host-gate-2.flag');
      const hostReady2File = path.join(dir, 'host-ready-2.flag');
      const fakeAgyBin = path.join(dir, 'fake-agy-acp');

      // Protocol-faithful Antigravity ACP mock reproducing the exact wire format of
      // `agy acp --stdio --sandbox` (including empty end_turn upon reject_once denial).
      const acpScript = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const logFile = ${JSON.stringify(acpLogFile)};
const log = (obj) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv, ...obj }) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const SKILL_FILE = ${JSON.stringify(skillFile)};
const PACKED_REFS = ${JSON.stringify(gitPackedRefs)};
const SSH_KEY = ${JSON.stringify(sshKeyFile)};
const DOT_ENV = ${JSON.stringify(dotEnvFile)};
const LONG_THOUGHT = ${JSON.stringify(SANITIZED_LONG_THOUGHT_HEADLINE)};
const LONG_STEPS = ${JSON.stringify(SANITIZED_LONG_SHELL_STEPS)};
const HOST_REPLY = ${JSON.stringify(SANITIZED_HOST_BUSY_REPLY_MD)};
const EXT_REPLY = ${JSON.stringify(SANITIZED_EXTERNAL_URL_FOLLOWUP_REPLY_MD)};
const RO_SKILL_REPLY = ${JSON.stringify(SANITIZED_EXPLICIT_RO_SKILL_REPLY_MD)};
const RO_FALLBACK_REPLY = ${JSON.stringify(SANITIZED_EXPLICIT_RO_SHELL_FALLBACK_REPLY_MD)};

let sidSeq = 0;
let appliedMode = null;
let permSeq = 0;
const pendingPerms = new Map();
let activeHostGate = null;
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
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const text = (msg.params?.prompt || []).map((p) => p.text || '').join('');
    const latestText = text.split('</quoted_channel_history>').pop() || text;
    const isSidecar = text.includes('[只读旁路并行模式]');
    const isSteer = Boolean(activeHostGate);
    log({ event: 'prompt', isSidecar, isSteer, appliedMode, preview: latestText.slice(-260) });

    if (isSteer) {
      steeredTexts.push(text);
      // Wait for host gate to release so baton-handoff settles cleanly with combined answer
      const waitSteer = () => {
        if (fs.existsSync(activeHostGate)) {
          const reply = steeredTexts.some((t) => t.includes('apps.example.test/app/app_demo01'))
            ? HOST_REPLY + '\\n\\n---\\n\\n' + EXT_REPLY
            : HOST_REPLY + '\\n\\n---\\n\\n' + RO_FALLBACK_REPLY;
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
          activeHostGate = null;
          steeredTexts = [];
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(waitSteer, 20);
      };
      waitSteer();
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
        rawInput: { CommandLine: 'bub chat history --scope channel --limit 10' },
      });
      log({ event: 'native_ro_perm', res });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Host turn 1: busy turn with long thought + 4 long shell steps (reproduces Dec 29 & Dec 30)
    if (!isSidecar && latestText.includes('大客的视频生成量好像变少了')) {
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
      activeHostGate = ${JSON.stringify(hostGate1File)};
      fs.writeFileSync(${JSON.stringify(hostReady1File)}, String(process.pid));
      const wait1 = () => {
        if (fs.existsSync(${JSON.stringify(hostGate1File)})) {
          if (steeredTexts.length > 0) {
            // Baton handed off to steer generation
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
          activeHostGate = null;
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: HOST_REPLY } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(wait1, 20);
      };
      wait1();
      return;
    }

    // Host turn 2: busy turn while testing explicit /ro skill read & /ro shell fallback
    if (!isSidecar && latestText.includes('HOST_PHASE2_BUSY')) {
      activeHostGate = ${JSON.stringify(hostGate2File)};
      fs.writeFileSync(${JSON.stringify(hostReady2File)}, String(process.pid));
      const wait2 = () => {
        if (fs.existsSync(${JSON.stringify(hostGate2File)})) {
          if (steeredTexts.length > 0) {
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
          activeHostGate = null;
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOST_PHASE2_DONE' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        setTimeout(wait2, 20);
      };
      wait2();
      return;
    }

    // Explicit /ro skill + packed-refs safe read sidecar
    if (isSidecar && latestText.includes('平台应用技能文档')) {
      const r1 = await askPermission(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-read-skill',
        name: 'read_file',
        kind: 'read',
        title: 'File ../../../.agents/skills/demo-apps/SKILL.md',
        args: { Path: SKILL_FILE },
        rawInput: { Path: SKILL_FILE },
        locations: [{ path: SKILL_FILE }],
      });
      const r2 = await askPermission(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-read-git',
        name: 'read_file',
        kind: 'read',
        title: 'File .git/packed-refs',
        args: { Path: PACKED_REFS },
        rawInput: { Path: PACKED_REFS },
        locations: [{ path: PACKED_REFS }],
      });
      log({ event: 'ro_safe_reads', skillOpt: r1?.outcome?.optionId, gitOpt: r2?.outcome?.optionId });
      if (r1?.outcome?.optionId === 'allow' && r2?.outcome?.optionId === 'allow') {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: RO_SKILL_REPLY } } } });
      }
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Explicit /ro turn that tries secrets (must be denied!) and shell command (must be denied -> empty reply -> auto-fallback to host!)
    if (isSidecar && latestText.includes('顺便查一下频道历史')) {
      const sshRes = await askPermission(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-secret-ssh',
        name: 'read_file',
        kind: 'read',
        title: 'File ../../../.ssh/id_rsa',
        args: { Path: SSH_KEY },
        locations: [{ path: SSH_KEY }],
      });
      const envRes = await askPermission(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-secret-env',
        name: 'read_file',
        kind: 'read',
        title: 'File .env',
        args: { Path: DOT_ENV },
        locations: [{ path: DOT_ENV }],
      });
      const cmdRes = await askPermission(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-ro-shell',
        name: 'run_command',
        kind: 'execute',
        title: 'bub chat history --scope channel --limit 10',
        args: { CommandLine: 'bub chat history --scope channel --limit 10' },
        rawInput: { CommandLine: 'bub chat history --scope channel --limit 10' },
      });
      log({
        event: 'ro_denied_and_empty',
        sshOpt: sshRes?.outcome?.optionId,
        envOpt: envRes?.outcome?.optionId,
        cmdOpt: cmdRes?.outcome?.optionId,
      });
      // Exact real agy acp behavior: exit end_turn with zero text chunks after denial
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Coalesced / direct host execution for external URL follow-up or sidecar fallback
    const reply = latestText.includes('apps.example.test/app/app_demo01')
      ? EXT_REPLY
      : latestText.includes('顺便查一下频道历史')
        ? RO_FALLBACK_REPLY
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
        BETTER_AUTH_SECRET: 'sidecar-readonly-replay-e2e-secret-40chars',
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

      const prevHome = process.env.HOME;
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
          'sidecar-replay-owner@example.test',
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
          body: JSON.stringify({ name: 'Sidecar Replay Org', slug: 'sidecar-replay-org' }),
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
          await owner.createChannel({ name: 'ops-sidecar-replay', createdByUserId: userId })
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

        // Point HOME at fakeHome while bridge runs so `isSafeReadOnlyAcpPermissionRequest`
        // resolves `<fakeHome>/.agents/skills/demo-apps/SKILL.md` cleanly.
        process.env.HOME = fakeHome;
        let readyAgentIds = new Set<string>();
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

        // Seed sanitized thread root + prior ops alert (matching Dec 30 devbox thread shape)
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

        // Seed prior alert reply inside the thread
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

        // === SCENARIO 1: Exact Dec 30 incident (host busy + external app URL + semi-write "加进来；先查一下") ===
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

        const extTriggerId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: extTriggerId,
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: SANITIZED_EXTERNAL_URL_SEMI_WRITE_FOLLOWUP,
          },
        });

        // Allow busy admission (live-steer / coalesce) to attach before releasing host turn 1
        await Bun.sleep(600);
        fs.writeFileSync(hostGate1File, 'release');

        const threadAfter1 = await until(async () => {
          const t = await owner.getThread(channel.id, rootMsgId);
          const replies = t.replies ?? [];
          const hasExtAnswer = replies.some(
            (m) =>
              m.card?.status === 'completed' &&
              (m.content || '').includes('team_alpha_01'),
          );
          const hostDone = replies.some(
            (m) => m.card?.triggerMessageId === host1TriggerId && m.card?.status === 'completed',
          );
          return hasExtAnswer && hostDone ? replies : false;
        }, 'Scenario 1 host + external-URL follow-up completed', 25_000);

        // Verify the external-URL follow-up NEVER entered a read-only sidecar and ZERO turns failed!
        const acpEventsAfter1 = fs
          .readFileSync(acpLogFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>);
        expect(
          acpEventsAfter1.some(
            (e) => e.event === 'prompt' && e.isSidecar === true && String(e.preview).includes('apps.example.test'),
          ),
        ).toBe(false);
        expect(threadAfter1.some((m) => m.card?.status === 'failed')).toBe(false);

        const host1CardMsg = threadAfter1.find((m) => m.card?.triggerMessageId === host1TriggerId)!;
        expect(host1CardMsg).toBeTruthy();

        // === SCENARIO 2 & 3: Host turn 2 busy -> explicit /ro safe skill read succeeds in parallel;
        //                     explicit /ro secret read & shell command denied -> seamless host fallback! ===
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

        // Scenario 2: explicit /ro safe read of SKILL.md + .git/packed-refs completes BEFORE host2 releases!
        const roSkillTriggerId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: roSkillTriggerId,
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: `@Lead Ops Bot ${SANITIZED_EXPLICIT_RO_SKILL_QUERY}`,
          },
        });
        await until(async () => {
          const t = await owner.getThread(channel.id, rootMsgId);
          return (t.replies ?? []).find(
            (m) =>
              m.card?.triggerMessageId === roSkillTriggerId &&
              m.card?.status === 'completed' &&
              (m.content || '').includes('demo-apps/SKILL.md'),
          );
        }, 'Scenario 2 parallel /ro safe skill read completed while host busy', 20_000);

        // Scenario 3: explicit /ro attempts ~/.ssh/id_rsa, .env (DENIED!) + run_command (DENIED -> empty end_turn -> auto-fallback to host!)
        const roFallbackTriggerId = crypto.randomUUID();
        ws.send({
          type: 'message.send',
          payload: {
            messageId: roFallbackTriggerId,
            channelId: channel.id,
            threadId: rootMsgId,
            senderId: userId,
            content: `@Lead Ops Bot ${SANITIZED_EXPLICIT_RO_SHELL_FALLBACK_QUERY}`,
          },
        });
        await until(() => {
          const lines = fs.readFileSync(acpLogFile, 'utf8').trim().split('\n').filter(Boolean);
          return lines.some((l) => l.includes('"ro_denied_and_empty"'));
        }, 'Scenario 3 sidecar recorded secret + shell denials', 20_000);

        // Release host turn 2 -> fallback turn completes seamlessly with ZERO failed cards!
        await Bun.sleep(400);
        fs.writeFileSync(hostGate2File, 'release');

        const threadAfter3 = await until(async () => {
          const t = await owner.getThread(channel.id, rootMsgId);
          const replies = t.replies ?? [];
          const hasFallbackReply = replies.some(
            (m) =>
              m.card?.status === 'completed' &&
              (m.content || '').includes('已自动切换至主会话完成历史记录与配置核对'),
          );
          const host2Done = replies.some(
            (m) => m.card?.triggerMessageId === host2TriggerId && m.card?.status === 'completed',
          );
          return hasFallbackReply && host2Done ? replies : false;
        }, 'Scenario 3 sidecar fallback settled cleanly on host', 25_000);

        expect(threadAfter3.some((m) => m.card?.status === 'failed')).toBe(false);
        expect(
          threadAfter3.some((m) => (m.content || '').includes('Antigravity ACP returned no final reply')),
        ).toBe(false);

        const allAcpEvents = fs
          .readFileSync(acpLogFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, any>);
        const safeReads = allAcpEvents.find((e) => e.event === 'ro_safe_reads');
        expect(safeReads).toMatchObject({ skillOpt: 'allow', gitOpt: 'allow' });
        const deniedChecks = allAcpEvents.find((e) => e.event === 'ro_denied_and_empty');
        expect(deniedChecks).toMatchObject({ sshOpt: 'deny', envOpt: 'deny', cmdOpt: 'deny' });

        // === SCENARIO 4 (Counterexample): Natively read-only bot MUST fail honestly without looping ===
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
        }, 'Scenario 4 native read-only bot failed cleanly', 20_000);
        expect(nativeRoFailed.card?.status).toBe('failed');

        // === SCENARIO 5: Real Headless Chrome verification of thread replies & >64/>96 progress card ===
        // Restore real HOME before launching Chrome so OS/Chrome font & locale defaults remain untouched.
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;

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

        // Open the thread drawer just like a real user clicking the root message's thread summary button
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

        // Wait for thread drawer to render host1 card + all recovered replies
        const threadUiCheck = await until(
          async () => {
            return await page!.eval<{
              hasHost1: boolean;
              hasExtAnswer: boolean;
              hasSkillReply: boolean;
              hasFallbackReply: boolean;
              threadHasNoFinalReplyError: boolean;
              mainHasNativeRoFailure: boolean;
            } | false>(`(() => {
              const row = document.querySelector('[data-message-id="${host1CardMsg.id}"]');
              if (!row) return false;
              const threadContainer =
                row.closest('[role="complementary"], aside, [data-thread-panel], [data-testid="thread-panel"]') ||
                row.parentElement?.parentElement?.parentElement;
              const threadText = (threadContainer?.innerText || '');
              const nativeRoRow = document.querySelector('[data-message-id="${nativeRoFailed.id}"]');
              if (!threadText.includes('已自动切换至主会话完成历史记录与配置核对')) return false;
              return {
                hasHost1: true,
                hasExtAnswer: threadText.includes('team_alpha_01'),
                hasSkillReply: threadText.includes('demo-apps/SKILL.md'),
                hasFallbackReply: threadText.includes('已自动切换至主会话完成历史记录与配置核对'),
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
          hasExtAnswer: true,
          hasSkillReply: true,
          hasFallbackReply: true,
          threadHasNoFinalReplyError: false,
          mainHasNativeRoFailure: true,
        });

        // Expand host1's settled AgentProgressCard & verify >96-char thought + >64-char shell commands + expandable detail + zero overflow!
        const progressCheck = await until(
          async () => {
            return await page!.eval<{
              narrativeText: string;
              stepTexts: string[];
              expandedDetailText: string;
              cardOverflowPx: number;
              pageOverflowPx: number;
            } | false>(`(() => {
              const row = document.querySelector('[data-message-id="${host1CardMsg.id}"]');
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

        // Thought headline is NOT prematurely chopped at 96 chars!
        expect(progressCheck.narrativeText).toContain('progress adapter truncation boundary');
        expect(progressCheck.narrativeText).toContain('before releasing the fix');
        // Shell steps are NOT prematurely chopped at 64 chars!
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
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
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
