import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BubaiClient } from '../../packages/chat-client/src';
import {
  auditSanitizedStdinIncidentFixture,
  INCIDENT_A_AFTER_VERIFICATION_JSON,
  INCIDENT_A_MAIN_FINAL_MD,
  INCIDENT_A_THREAD_DETAIL_MD,
  INCIDENT_A_TRAILING_AGENT_TEXT,
  INCIDENT_B_FINAL_WITH_FILES_MD,
  INCIDENT_B_MID_AUX_1_MD,
  INCIDENT_B_MID_AUX_2_MD,
  INCIDENT_B_POST_FINAL_THREAD_MD,
  SANITIZED_CHAT_SEND_MD,
  SANITIZED_HANDOFF_SUMMARY_MD,
  SANITIZED_INLINE_BULLET_LIST_MD,
  SANITIZED_SCHEDULE_PROMPT_MD,
  SANITIZED_THREAD_DIRECT_REPLY_MD,
  SANITIZED_TINY_PNG,
} from '../fixtures/sanitized-cli-stdin-heredoc-incident';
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
const FIXTURE_FILE = path.resolve(import.meta.dir, '../fixtures/sanitized-cli-stdin-heredoc-incident.ts');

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
  timeout = 25_000,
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

describe('Sanitized CLI --text - heredoc incident replay E2E', () => {
  test('fixture passes zero-leak sanitization audit and auditor catches real leak counterexamples', () => {
    const fixtureSource = fs.readFileSync(FIXTURE_FILE, 'utf8');
    expect(auditSanitizedStdinIncidentFixture(fixtureSource)).toEqual([]);

    // Sanity-check structural fidelity to both original incidents.
    expect(INCIDENT_A_MAIN_FINAL_MD.length).toBeGreaterThan(800);
    expect(INCIDENT_A_MAIN_FINAL_MD).toContain('`<li>`');
    expect(INCIDENT_A_MAIN_FINAL_MD).toContain('**防自嗨验真**');
    expect(INCIDENT_A_THREAD_DETAIL_MD.length).toBeGreaterThan(3_000);
    expect(INCIDENT_A_THREAD_DETAIL_MD).toContain('| Wave | MR 链接 |');
    expect(INCIDENT_A_THREAD_DETAIL_MD).toContain('|---|---:|---:|---:|');
    expect(INCIDENT_B_FINAL_WITH_FILES_MD).toContain('render-shot-alpha.png');
    expect(INCIDENT_B_FINAL_WITH_FILES_MD).toContain('render-shot-beta.png');

    // Counterexamples: prove the sanitizer audit actually catches leaks (using synthetic probe values).
    const probeLeakText = [
      'http://10.' + '254.0.99:4000/channel/11111111-2222-4333-8444-555555555555',
      '/Users/' + 'alice/repo',
      'https://internal.corp-host.net/merge_requests/999',
      'projectId=98765432101234',
      '~/.bubai' + '-dev/config.json',
    ].join('\n');
    const findings = auditSanitizedStdinIncidentFixture(probeLeakText);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has('private_rfc1918_10_ip')).toBe(true);
    expect(rules.has('real_uuid_v4')).toBe(true);
    expect(rules.has('real_user_home_path')).toBe(true);
    expect(rules.has('non_example_http_url')).toBe(true);
    expect(rules.has('long_opaque_numeric_id')).toBe(true);
    expect(rules.has('real_local_state_dir')).toBe(true);
  });

  test(
    'replays sanitized Dec 29 & Dec 26 heredoc incidents end-to-end across real POSIX sh, bundled CLI, Direct bridge, PGlite API, and headless Chrome UI',
    async () => {
      if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
        throw new Error(`Missing built web bundle at ${WEB_DIST}; run pnpm --filter @bubai/web build first`);
      }
      const chromeBinary = findChromeBinary();
      if (!chromeBinary) {
        throw new Error('Chrome binary not found; set CHROME_PATH');
      }

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-stdin-heredoc-replay-'));
      const bundle = path.join(dir, 'bub.mjs');
      execFileSync(path.join(ROOT, 'apps/cli/node_modules/.bin/esbuild'), [
        path.join(ROOT, 'apps/cli/src/index.ts'),
        '--bundle',
        '--platform=node',
        '--format=esm',
        '--target=node22',
        '--outfile=' + bundle,
        '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
      ]);

      const bubBin = path.join(dir, 'bub');
      fs.writeFileSync(bubBin, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o700 });

      // Persist fixture payloads to JSON inside the temp dir so the fixture CLI executes real `/bin/sh` heredocs.
      const payloadsFile = path.join(dir, 'incident-payloads.json');
      const resultsFile = path.join(dir, 'turn-results.json');
      fs.writeFileSync(
        payloadsFile,
        JSON.stringify({
          incidentAMainFinal: INCIDENT_A_MAIN_FINAL_MD,
          incidentAThreadDetail: INCIDENT_A_THREAD_DETAIL_MD,
          incidentATrailingText: INCIDENT_A_TRAILING_AGENT_TEXT,
          incidentAAfterJson: INCIDENT_A_AFTER_VERIFICATION_JSON,
          incidentBMidAux1: INCIDENT_B_MID_AUX_1_MD,
          incidentBMidAux2: INCIDENT_B_MID_AUX_2_MD,
          incidentBFinalWithFiles: INCIDENT_B_FINAL_WITH_FILES_MD,
          incidentBPostFinalThread: INCIDENT_B_POST_FINAL_THREAD_MD,
          inlineBulletList: SANITIZED_INLINE_BULLET_LIST_MD,
          handoffSummary: SANITIZED_HANDOFF_SUMMARY_MD,
          schedulePrompt: SANITIZED_SCHEDULE_PROMPT_MD,
          threadDirectReply: SANITIZED_THREAD_DIRECT_REPLY_MD,
          tinyPngBase64: SANITIZED_TINY_PNG.toString('base64'),
        }),
      );

      const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const prompt = fs.readFileSync(0, 'utf8');
const latestTurnPrompt = prompt.split('</quoted_channel_history>').pop() || prompt;
const payloads = JSON.parse(fs.readFileSync(${JSON.stringify(payloadsFile)}, 'utf8'));
const resultsPath = ${JSON.stringify(resultsFile)};
const results = fs.existsSync(resultsPath) ? JSON.parse(fs.readFileSync(resultsPath, 'utf8')) : {};
const pngBuf = Buffer.from(payloads.tinyPngBase64, 'base64');

const runSh = (script) => {
  try {
    const stdout = execFileSync('/bin/sh', ['-c', script], {
      env: process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || err.message || err),
    };
  }
};

const heredoc = (cmd, body, marker = 'BUB_HEREDOC_EOF') => cmd + " <<'" + marker + "'\\n" + body + "\\n" + marker;
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\\\''") + "'";

if (latestTurnPrompt.includes('REPLAY-INCIDENT-A')) {
  const outDir = process.env.BUBAI_OUTPUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'editor-perf-after.png'), pngBuf);
  fs.writeFileSync(path.join(outDir, 'after-verification.json'), payloads.incidentAAfterJson, 'utf8');

  // Counterexamples before final settlement: empty stdin / bare --text must fail loud and post nothing
  const emptyDashRes = runSh('bub chat post --kind auxiliary --text - </dev/null');
  const emptyDashWithFileRes = runSh('bub chat post --kind auxiliary --file "$BUBAI_OUTPUT_DIR/editor-perf-after.png" --text - </dev/null');
  const emptyStdinFlagRes = runSh('bub chat post --kind auxiliary --stdin </dev/null');
  const bareTextRes = runSh('bub chat post --kind auxiliary --text');

  // Step 850 equivalent: publish main-channel concise final via real POSIX shell heredoc --text -
  const finalRes = runSh(heredoc('bub chat post --kind final --text - --json', payloads.incidentAMainFinal));

  // Step 852 equivalent: post-final --file upload on --thread self must be rejected cleanly with zero stray post
  const lateUploadRes = runSh(
    heredoc(
      'bub chat post --kind auxiliary --thread self --file "$BUBAI_OUTPUT_DIR/editor-perf-after.png" --file "$BUBAI_OUTPUT_DIR/after-verification.json" --text -',
      payloads.incidentAThreadDetail,
    ),
  );

  // Step 854 equivalent: retry text-only ~4.6KB Markdown detail report into self-thread via --text - heredoc
  const threadDetailRes = runSh(
    heredoc('bub chat post --kind auxiliary --thread self --text - --json', payloads.incidentAThreadDetail),
  );

  // Counterexample: inline Markdown bullet list starting with "- " must NOT be misread as stdin alias "-"
  const inlineBulletRes = runSh(
    'bub chat post --kind auxiliary --thread self --text ' + shQuote(payloads.inlineBulletList) + ' --json',
  );

  // Cross-subcommand parity: chat handoff --summary - and schedule add --prompt - (plus empty stdin counterexamples)
  const handoffEmptyRes = runSh('bub chat handoff --summary - </dev/null');
  const handoffOkRes = runSh(heredoc('bub chat handoff --summary - --json', payloads.handoffSummary));
  const scheduleEmptyRes = runSh('bub schedule add --every 10m --silent --prompt - </dev/null');
  const scheduleOkRes = runSh(heredoc('bub schedule add --every 10m --silent --prompt - --json', payloads.schedulePrompt));
  const scheduleListRes = runSh('bub schedule list --json');

  results.incidentA = {
    emptyDashRes,
    emptyDashWithFileRes,
    emptyStdinFlagRes,
    bareTextRes,
    finalRes,
    lateUploadRes,
    threadDetailRes,
    inlineBulletRes,
    handoffEmptyRes,
    handoffOkRes,
    scheduleEmptyRes,
    scheduleOkRes,
    scheduleListRes,
  };
  fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2));

  console.log(JSON.stringify({ type: 'system', session_id: 'sess-incident-a' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 'sess-incident-a',
    result: payloads.incidentATrailingText,
  }));
} else if (latestTurnPrompt.includes('REPLAY-INCIDENT-B')) {
  const outDir = process.env.BUBAI_OUTPUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'render-shot-alpha.png'), pngBuf);
  fs.writeFileSync(path.join(outDir, 'render-shot-beta.png'), pngBuf);

  const aux1Res = runSh(heredoc('bub chat post --kind auxiliary --text - --json', payloads.incidentBMidAux1));
  const aux2Res = runSh(heredoc('bub chat post --kind auxiliary --text - --json', payloads.incidentBMidAux2));
  const finalFilesRes = runSh(
    heredoc(
      'bub chat post --kind final --file "$BUBAI_OUTPUT_DIR/render-shot-alpha.png" --file "$BUBAI_OUTPUT_DIR/render-shot-beta.png" --text - --json',
      payloads.incidentBFinalWithFiles,
    ),
  );
  const postFinalThreadRes = runSh(
    heredoc('bub chat post --kind auxiliary --thread self --text - --json', payloads.incidentBPostFinalThread),
  );

  results.incidentB = {
    sawHandoffSummary:
      prompt.includes('<session_handoff>') &&
      prompt.includes('已收口 Wave 1~3 验收与冷启动基线') &&
      prompt.includes('editor-perf-after.png'),
    aux1Res,
    aux2Res,
    finalFilesRes,
    postFinalThreadRes,
  };
  fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2));

  console.log(JSON.stringify({ type: 'system', session_id: 'sess-incident-b' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 'sess-incident-b',
    result: 'Suppressed trailing output after final with files',
  }));
} else {
  // Existing-thread counterexample: --thread self must be rejected cleanly inside a thread
  const insideThreadSelfRes = runSh(
    heredoc('bub chat post --kind auxiliary --thread self --text -', 'Should never split inside an existing thread'),
  );
  results.existingThread = { insideThreadSelfRes };
  fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2));

  console.log(JSON.stringify({ type: 'system', session_id: 'sess-incident-thread' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 'sess-incident-thread',
    result: payloads.threadDirectReply,
  }));
}
`;
      const claudeBin = path.join(dir, 'claude');
      fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

      const port = freePort();
      const serverUrl = `http://127.0.0.1:${port}`;
      const uploadDir = path.join(dir, 'uploads');
      const env = buildHermeticEnv({
        PATH: dir + path.delimiter + (process.env.PATH || ''),
        BUBAI_URL: serverUrl,
        BUBAI_CONFIG_DIR: dir,
        BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
        S3_BUCKET: '',
        S3_ACCESS_KEY_ID: '',
        S3_SECRET_ACCESS_KEY: '',
      });

      const serverCmd = resolveServerCommand();
      const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
        cwd: dir,
        env: {
          ...env,
          PORT: String(port),
          BUBAI_BIND_HOST: '127.0.0.1',
          DATABASE_URL: '',
          DATA_DIR: dir,
          UPLOAD_DIR: uploadDir,
          STATIC_DIR: WEB_DIST,
          BOTMUX_DISABLED: 'true',
          BUBAI_AUTH_REQUIRED: 'true',
          BETTER_AUTH_URL: serverUrl,
          BETTER_AUTH_SECRET: 'stdin-heredoc-replay-e2e-secret-forty-chars',
          NODE_ENV: 'test',
          BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
          CLOUDFLARE_ACCOUNT_ID: '',
          CLOUDFLARE_EMAIL_API_TOKEN: '',
          EMAIL_FROM: '',
          BUBAI_BOT_TOKEN: '',
        },
        stdout: Bun.file(path.join(dir, 'server.log')),
        stderr: Bun.file(path.join(dir, 'server.stderr')),
      });

      async function runBub(args: string[], extraEnv?: Record<string, string>) {
        const invocation = crypto.randomUUID();
        const outFile = path.join(dir, invocation + '.stdout');
        const errFile = path.join(dir, invocation + '.stderr');
        const proc = Bun.spawn([process.execPath, bundle, ...args], {
          env: { ...env, ...extraEnv },
          stdout: Bun.file(outFile),
          stderr: Bun.file(errFile),
        });
        const code = await proc.exited;
        return {
          code,
          out: fs.readFileSync(outFile, 'utf8'),
          err: fs.readFileSync(errFile, 'utf8'),
        };
      }

      async function runSh(script: string, extraEnv?: Record<string, string>) {
        const invocation = crypto.randomUUID();
        const outFile = path.join(dir, invocation + '.stdout');
        const errFile = path.join(dir, invocation + '.stderr');
        const proc = Bun.spawn(['/bin/sh', '-c', script], {
          env: { ...env, ...extraEnv },
          stdout: Bun.file(outFile),
          stderr: Bun.file(errFile),
        });
        const code = await proc.exited;
        return {
          code,
          out: fs.readFileSync(outFile, 'utf8'),
          err: fs.readFileSync(errFile, 'utf8'),
        };
      }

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
          'replay-owner@example.test',
          'Alice',
          'Password123!',
          () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'),
        );
        expect(signup.status).toBe(200);
        const identity = (await signup.json()) as { token?: string; user: { id: string } };
        const token = signup.headers.get('set-auth-token') ?? identity.token;
        expect(token).toBeTruthy();
        const setCookies = signup.headers.getSetCookie();
        env.BUBAI_TOKEN = token!;
        const userId = identity.user.id;

        const authHeaders = {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          Origin: serverUrl,
        };
        const createdOrg = await fetch(serverUrl + '/api/auth/organization/create', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ name: 'Replay Workspace', slug: 'replay-workspace' }),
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
        const channel = (await owner.createChannel({ name: 'editor-perf-replay', createdByUserId: userId })).channel;

        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token, userId }));
        const addRes = await runBub([
          'agent', 'add', '--cli', 'claude',
          '--name', 'Perf Lead Bot',
          '--cwd', dir,
          '--channel', channel.id,
          '--permission', 'full-access',
        ]);
        if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

        const statusAfterAdd = await until(async () => {
          const st = await runBub(['status', '--json']);
          if (st.code !== 0) return false;
          const parsed = JSON.parse(st.out);
          return parsed.bridge?.state === 'online' ? parsed : false;
        }, 'bridge online', 20_000);
        const botId: string = statusAfterAdd.agents?.[0]?.agentId || statusAfterAdd.agents?.[0]?.id;
        expect(botId).toBeTruthy();

        let wsOpen = false;
        ws = owner.connectWebSocket({
          userId,
          onStateChange: (s) => {
            if (s === 'open') wsOpen = true;
          },
          onEvent: () => {},
        });
        await until(() => wsOpen, 'ws open');

        // === TURN 1: Replay Incident A (Dec 29 devbox --text - <<'EOF' main final + self-thread detail) ===
        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            senderId: userId,
            content: '@Perf Lead Bot REPLAY-INCIDENT-A',
          },
        });

        await until(
          () => fs.existsSync(resultsFile) && Boolean(JSON.parse(fs.readFileSync(resultsFile, 'utf8')).incidentA),
          'Incident A turn results recorded',
          30_000,
        );
        // Allow post-command turn settlement suppression to finish cleanly.
        await Bun.sleep(400);

        const resultsAfterA = JSON.parse(fs.readFileSync(resultsFile, 'utf8')).incidentA;
        // Counterexamples must fail loud
        expect(resultsAfterA.emptyDashRes.code).not.toBe(0);
        expect(resultsAfterA.emptyDashRes.stderr).toContain('Expected non-empty text on stdin when using --text -.');
        expect(resultsAfterA.emptyDashWithFileRes.code).not.toBe(0);
        expect(resultsAfterA.emptyDashWithFileRes.stderr).toContain('Expected non-empty text on stdin when using --text -.');
        expect(resultsAfterA.emptyStdinFlagRes.code).not.toBe(0);
        expect(resultsAfterA.emptyStdinFlagRes.stderr).toContain('Expected non-empty text on stdin when using --stdin.');
        expect(resultsAfterA.bareTextRes.code).not.toBe(0);
        expect(resultsAfterA.bareTextRes.stderr).toContain('Missing value for --text');

        // Main final + post-final --file rejection + self-thread text-only detail + inline bullet
        expect(resultsAfterA.finalRes.code).toBe(0);
        const finalResJson = JSON.parse(resultsAfterA.finalRes.stdout);
        expect(finalResJson.ok).toBe(true);
        const finalMsgAId: string = finalResJson.messageId || finalResJson.message?.id;
        expect(finalMsgAId).toBeTruthy();

        expect(resultsAfterA.lateUploadRes.code).not.toBe(0);
        expect(resultsAfterA.lateUploadRes.stderr).toContain('Cannot upload --file after --kind final');

        expect(resultsAfterA.threadDetailRes.code).toBe(0);
        const threadDetailJson = JSON.parse(resultsAfterA.threadDetailRes.stdout);
        expect(threadDetailJson.ok).toBe(true);
        expect(threadDetailJson.message?.threadId).toBe(finalMsgAId);
        const detailReplyAId: string = threadDetailJson.message.id;

        expect(resultsAfterA.inlineBulletRes.code).toBe(0);

        // Cross-subcommand parity: chat handoff --summary - and schedule add --prompt -
        expect(resultsAfterA.handoffEmptyRes.code).not.toBe(0);
        expect(resultsAfterA.handoffEmptyRes.stderr).toContain('Expected non-empty text on stdin when using --summary -.');
        expect(resultsAfterA.handoffOkRes.code).toBe(0);
        expect(JSON.parse(resultsAfterA.handoffOkRes.stdout).summary).toBe(SANITIZED_HANDOFF_SUMMARY_MD);

        expect(resultsAfterA.scheduleEmptyRes.code).not.toBe(0);
        expect(resultsAfterA.scheduleEmptyRes.stderr).toContain('Expected non-empty text on stdin when using --prompt -.');
        expect(resultsAfterA.scheduleOkRes.code).toBe(0);
        const createdSchedule = JSON.parse(resultsAfterA.scheduleOkRes.stdout).schedule;
        expect(createdSchedule?.prompt).toBe(SANITIZED_SCHEDULE_PROMPT_MD);
        const listedSchedules = JSON.parse(resultsAfterA.scheduleListRes.stdout).schedules;
        expect(listedSchedules.some((s: { prompt?: string }) => s.prompt === SANITIZED_SCHEDULE_PROMPT_MD)).toBe(true);

        // Verify persisted PGlite DB messages for Incident A: NEVER literal "-", zero duplicate auto-settlement!
        const msgsAfterA = (await owner.getChannelMessages(channel.id, userId)).messages;
        const botMainMsgsAfterA = msgsAfterA.filter((m) => m.senderRole === 'agent' && !m.threadId);
        expect(botMainMsgsAfterA).toHaveLength(1);
        expect(botMainMsgsAfterA[0]!.id).toBe(finalMsgAId);
        expect(botMainMsgsAfterA[0]!.content).toBe(INCIDENT_A_MAIN_FINAL_MD);
        expect(botMainMsgsAfterA[0]!.content).not.toBe('-');
        expect(msgsAfterA.some((m) => m.content === INCIDENT_A_TRAILING_AGENT_TEXT)).toBe(false);
        expect(msgsAfterA.some((m) => m.content === '-')).toBe(false);

        const threadA = await owner.getThread(channel.id, finalMsgAId);
        expect(threadA.replies).toHaveLength(2);
        expect(threadA.replies[0]!.id).toBe(detailReplyAId);
        expect(threadA.replies[0]!.content).toBe(INCIDENT_A_THREAD_DETAIL_MD);
        expect(threadA.replies[0]!.content).not.toBe('-');
        expect(threadA.replies[1]!.content).toBe(SANITIZED_INLINE_BULLET_LIST_MD);

        // === TURN 2: Replay Incident B (Dec 26 prod ledger --kind final --file ... --file ... --text - <<'EOF') ===
        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            senderId: userId,
            content: '@Perf Lead Bot REPLAY-INCIDENT-B',
          },
        });

        await until(
          () => fs.existsSync(resultsFile) && Boolean(JSON.parse(fs.readFileSync(resultsFile, 'utf8')).incidentB),
          'Incident B turn results recorded',
          30_000,
        );
        await Bun.sleep(400);

        const resultsAfterB = JSON.parse(fs.readFileSync(resultsFile, 'utf8')).incidentB;
        expect(resultsAfterB.sawHandoffSummary).toBe(true);
        expect(resultsAfterB.aux1Res.code).toBe(0);
        expect(resultsAfterB.aux2Res.code).toBe(0);
        expect(resultsAfterB.finalFilesRes.code).toBe(0);
        expect(resultsAfterB.postFinalThreadRes.code).toBe(0);
        const finalBJson = JSON.parse(resultsAfterB.finalFilesRes.stdout);
        const finalMsgBId: string = finalBJson.messageId || finalBJson.message?.id;
        expect(finalMsgBId).toBeTruthy();

        const msgsAfterB = (await owner.getChannelMessages(channel.id, userId)).messages;
        const finalMsgB = msgsAfterB.find((m) => m.id === finalMsgBId);
        expect(finalMsgB).toBeTruthy();
        expect(finalMsgB!.content).toBe(INCIDENT_B_FINAL_WITH_FILES_MD);
        expect(finalMsgB!.content).not.toBe('-');
        expect(finalMsgB!.attachments?.map((a) => a.name)).toEqual([
          'render-shot-alpha.png',
          'render-shot-beta.png',
        ]);
        expect(msgsAfterB.some((m) => m.content === INCIDENT_B_MID_AUX_1_MD)).toBe(true);
        expect(msgsAfterB.some((m) => m.content === INCIDENT_B_MID_AUX_2_MD)).toBe(true);
        expect(msgsAfterB.some((m) => m.content === '-')).toBe(false);

        const threadB = await owner.getThread(channel.id, finalMsgBId);
        expect(threadB.replies).toHaveLength(1);
        expect(threadB.replies[0]!.content).toBe(INCIDENT_B_POST_FINAL_THREAD_MD);

        // === TURN 3: Existing-thread counterexample inside Turn 1's thread ===
        ws.send({
          type: 'message.send',
          payload: {
            messageId: crypto.randomUUID(),
            channelId: channel.id,
            threadId: finalMsgAId,
            senderId: userId,
            content: '@Perf Lead Bot EXISTING-THREAD-CHECK',
          },
        });

        await until(
          async () => {
            const t = await owner.getThread(channel.id, finalMsgAId);
            return t.replies.some((r) => r.content === SANITIZED_THREAD_DIRECT_REPLY_MD) ? t : false;
          },
          'existing-thread turn reply persisted',
          25_000,
        );
        const resultsThread = JSON.parse(fs.readFileSync(resultsFile, 'utf8')).existingThread;
        expect(resultsThread.insideThreadSelfRes.code).not.toBe(0);
        expect(resultsThread.insideThreadSelfRes.stderr).toContain('Cannot use --thread self inside an existing thread');

        // === Direct CLI `bub chat send --text - <<'EOF'` parity & empty-stdin counterexample ===
        const sendBot = await owner.provisionAgent({
          name: 'CLI Send Bot',
          adapterType: 'gateway',
          channelId: channel.id,
          autoReply: false,
          issueKey: true,
        });
        expect(sendBot.apiKey).toBeTruthy();
        const sendBotEnv = { BUBAI_TOKEN: sendBot.apiKey!, BUBAI_BOT_TOKEN: sendBot.apiKey! };
        const chatSendEmpty = await runSh(
          `bub chat send --channel ${JSON.stringify(channel.id)} --bot ${JSON.stringify(sendBot.agent.id)} --text - </dev/null`,
          sendBotEnv,
        );
        expect(chatSendEmpty.code).not.toBe(0);
        expect(chatSendEmpty.err).toContain('Expected non-empty text on stdin when using --text -.');

        const chatSendOk = await runSh(
          `bub chat send --channel ${JSON.stringify(channel.id)} --bot ${JSON.stringify(sendBot.agent.id)} --text - --json <<'BUB_SEND_EOF'\n${SANITIZED_CHAT_SEND_MD}\nBUB_SEND_EOF`,
          sendBotEnv,
        );
        if (chatSendOk.code !== 0) {
          throw new Error(`bub chat send failed (${chatSendOk.code}): ${chatSendOk.err || chatSendOk.out}`);
        }
        const msgsAfterChatSend = (await owner.getChannelMessages(channel.id, userId)).messages;
        expect(msgsAfterChatSend.some((m) => m.content === SANITIZED_CHAT_SEND_MD)).toBe(true);
        expect(msgsAfterChatSend.some((m) => m.content === '-')).toBe(false);

        // === REAL HEADLESS CHROME VERIFICATION (exact user-facing symptom guard: never a blank bullet!) ===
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
            chromeLangArg('en'),
            '--window-size=1440,960',
            `--remote-debugging-port=${chromePort}`,
            `--user-data-dir=${chromeUserData}`,
            'about:blank',
          ],
          { stdout: 'ignore', stderr: 'ignore' },
        );
        page = await CdpSession.connect(chromePort);
        await applyBrowserLocale(page, 'en');
        await page.send('Page.enable');
        await page.send('Runtime.enable');
        await page.send('Console.enable');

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

        await page.send('Page.navigate', { url: `${serverUrl}/channel/${channel.id}` });

        // Wait for both Incident A and Incident B final messages to render in the main channel timeline
        const mainDomCheck = await until(
          async () => {
            return await page!.eval<{
              aText: string;
              aHasThreadSummary: boolean;
              bText: string;
              bImgCount: number;
            } | false>(`(() => {
              const rowA = document.querySelector('[data-message-id="${finalMsgAId}"]');
              const rowB = document.querySelector('[data-message-id="${finalMsgBId}"]');
              if (!rowA || !rowB) return false;
              const aText = rowA.innerText || '';
              const bText = rowB.innerText || '';
              if (!aText.includes('防自嗨验真') || !bText.includes('render-shot-alpha.png')) return false;
              return {
                aText,
                aHasThreadSummary: Boolean(rowA.querySelector('[data-thread-summary][data-reply-connector]')),
                bText,
                bImgCount: rowB.querySelectorAll('img').length,
              };
            })()`);
          },
          'Incident A & B messages rendered in Chrome timeline',
          30_000,
        );

        expect(mainDomCheck.aText).toContain('文档编辑器稳定性与首屏性能优化');
        expect(mainDomCheck.aText).toContain('!101');
        expect(mainDomCheck.aText).toContain('<li>');
        expect(mainDomCheck.aHasThreadSummary).toBe(true);
        expect(mainDomCheck.bText).toContain('两版雪景场景成图已生成完毕');
        expect(mainDomCheck.bText).toContain('render-shot-alpha.png');
        expect(mainDomCheck.bText).toContain('render-shot-beta.png');
        expect(mainDomCheck.bImgCount).toBeGreaterThanOrEqual(2);

        // Open Incident A's self-thread by clicking its thread-open button
        await until(
          async () => {
            return await page!.eval<boolean>(`(() => {
              const btn = document.querySelector('[data-message-id="${finalMsgAId}"] [data-thread-summary][data-reply-connector]');
              if (!(btn instanceof HTMLElement)) return false;
              btn.scrollIntoView({ block: 'center', behavior: 'instant' });
              btn.click();
              return true;
            })()`);
          },
          'Incident A thread open button clicked',
          15_000,
        );
        // Wait for the thread sheet to mount and render the ~4.6KB Markdown report
        let lastThreadDiag = '';
        const threadDomCheck = await until(
          async () => {
            const snap = await page!.eval<{
              ready: boolean;
              diag: string;
              textLen: number;
              tableCount: number;
              h3Count: number;
              hasMrLink: boolean;
              hasPreviewLink: boolean;
              hasBulletText: boolean;
              hasDirectThreadReply: boolean;
            }>(`(() => {
              const threadContainer = document.querySelector('[data-thread-rows]');
              const allIds = Array.from(document.querySelectorAll('[data-thread-rows] [data-message-id]')).map((el) => el.getAttribute('data-message-id'));
              const detailRow = document.querySelector('[data-thread-rows] [data-message-id="${detailReplyAId}"]');
              if (!threadContainer || !detailRow) {
                return {
                  ready: false,
                  diag: 'threadContainer=' + Boolean(threadContainer) + ' rowIds=' + JSON.stringify(allIds) + ' url=' + location.href,
                  textLen: 0, tableCount: 0, h3Count: 0, hasMrLink: false, hasPreviewLink: false, hasBulletText: false, hasDirectThreadReply: false,
                };
              }
              const toggle = detailRow.querySelector('[data-testid="message-body-collapse-toggle"]');
              if (toggle && toggle.getAttribute('aria-expanded') === 'false') {
                toggle.click();
              }
              const text = detailRow.textContent || '';
              if (!text.includes('工作区恢复与未验证边界')) {
                return {
                  ready: false,
                  diag: 'detailRow textLen=' + text.length + ' preview=' + JSON.stringify(text.slice(0, 200)),
                  textLen: text.length, tableCount: 0, h3Count: 0, hasMrLink: false, hasPreviewLink: false, hasBulletText: false, hasDirectThreadReply: false,
                };
              }
              const links = Array.from(detailRow.querySelectorAll('a')).map((a) => a.getAttribute('href') || '');
              return {
                ready: true,
                diag: 'ok',
                textLen: text.length,
                tableCount: detailRow.querySelectorAll('table').length,
                h3Count: detailRow.querySelectorAll('h3').length,
                hasMrLink: links.some((href) => href.includes('https://git.example.test/acme/editor-web/merge_requests/101')),
                hasPreviewLink: links.some((href) => href.includes('https://app.example.test/envs/injectors/v3')),
                hasBulletText: (threadContainer.textContent || '').includes('保留普通列表首行'),
                hasDirectThreadReply: (threadContainer.textContent || '').includes('已在话题内直接单条回复'),
              };
            })()`);
            lastThreadDiag = snap.diag;
            return snap.ready ? snap : false;
          },
          'Incident A self-thread Markdown tables rendered in Chrome',
          20_000,
        ).catch((err) => {
          throw new Error(`${String(err)} (diag: ${lastThreadDiag})`);
        });

        expect(threadDomCheck.textLen).toBeGreaterThan(2_000);
        expect(threadDomCheck.tableCount).toBe(2);
        expect(threadDomCheck.h3Count).toBe(5);
        expect(threadDomCheck.hasMrLink).toBe(true);
        expect(threadDomCheck.hasPreviewLink).toBe(true);
        expect(threadDomCheck.hasBulletText).toBe(true);
        expect(threadDomCheck.hasDirectThreadReply).toBe(true);
        expect(page.consoleErrors).toEqual([]);
      } finally {
        try {
          page?.close();
        } catch {}
        try {
          chromeProc?.kill();
          await chromeProc?.exited;
        } catch {}
        await runBub(['stop']).catch(() => {});
        ws?.close();
        server.kill();
        await server.exited;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
