import { resolveServerCommand } from '../helpers/spawn-server';
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { BubaiClient, type ChatMessage } from '../../packages/chat-client/src';
import { freePort } from './local-services';

const root = path.resolve(import.meta.dir, '../..');

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  label: string,
  timeout = 20_000,
  pollMs = 100,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(pollMs);
  }
  throw new Error('Timed out: ' + label);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function resolveInstalledAgy(): string | undefined {
  const candidates = [
    process.env.BUBAI_LIVE_AGY_BIN?.trim(),
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    'agy',
  ].filter((v): v is string => Boolean(v));
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (probe.status === 0) return bin;
  }
  return undefined;
}

const liveDirectTargets = (process.env.BUBAI_LIVE_DIRECT ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const runLiveAgy =
  process.env.BUBAI_E2E_LIVE_AGY === '1' ||
  liveDirectTargets.includes('antigravity') ||
  liveDirectTargets.includes('agy');

const CONV_MAIN = '935998a6-16c5-40c8-9e28-00ade79c1630';
const CONV_OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/**
 * Fake `agy` binary that accurately reproduces Antigravity CLI's `--output-format stream-json`
 * head-of-line blocking behavior observed in production:
 * - While a background `run_command` step is RUNNING, `agy` emits ZERO bytes on stdout/stderr
 *   even as it writes periodic wakeup steps to `transcript.jsonl` and command output to `tasks/task-*.log`.
 * - Once the background command completes, `agy` flushes the held-back steps + `system_message` + `result`.
 * - Under default config (`BUBAI_TURN_IDLE_TIMEOUT_MS` unset -> disabled), this turn survives cleanly without
 *   any disk-polling monitor.
 * - For `true-hang-with-noise` under explicit opt-in `BUBAI_TURN_IDLE_TIMEOUT_MS`, it emits the initial RUNNING
 *   tool step, creates a 0-byte timer log, spawns a SIGTERM-ignoring descendant, and writes nothing further so
 *   the opt-in idle guard MUST still abort and reap the entire process group.
 */
const fakeAgyScript = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

if (process.argv[2] === 'models') {
  console.log(JSON.stringify([{ id: 'gemini-test', label: 'Gemini Test' }]));
  process.exit(0);
}

const brainDir = process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR;
const convId = ${JSON.stringify(CONV_MAIN)};
const promptArg = process.argv.find((a) => a.startsWith('-p=')) || '';
const prompt = promptArg.slice(3);
const currentLine = prompt.trim().split(/\\r?\\n/).at(-1) || '';
const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
const tasksDir = path.join(brainDir, convId, '.system_generated', 'tasks');
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(tasksDir, { recursive: true });
const transcriptPath = path.join(logsDir, 'transcript.jsonl');
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');

emit({ event: 'init', conversation_id: convId });
emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: 311, state: 'DONE', step_type: 'user_input' } });

if (currentLine.includes('hol-blocked-active')) {
  // Emit pre-tool narration (must be demoted to commentary once tool starts), then emit
  // background run_command ACTIVE and strictly ZERO stdout/stderr bytes for 5.4s (> 2x idleTimeoutMs).
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 313,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'PRE_TOOL_NARRATION',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 314,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
    },
  });
  const taskLog = path.join(tasksDir, 'task-314.log');
  fs.writeFileSync(taskLog, 'started e2e run\\n', 'utf8');
  let tick = 0;
  const interval = setInterval(() => {
    tick += 1;
    // Alternate task log output and transcript wakeup steps, mirroring real agy background polling.
    if (tick % 2 === 1) {
      fs.appendFileSync(taskLog, 'running suite tick ' + tick + '\\n', 'utf8');
    } else {
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({ step_index: 314 + tick, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'still running ' + tick }) + '\\n',
        'utf8',
      );
    }
    if (tick >= 9) {
      clearInterval(interval);
      // Background task finishes: now agy unblocks and flushes all held-back stream-json events.
      emit({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: 314, state: 'DONE', step_type: 'tool', tool_name: 'run_command' },
      });
      emit({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: 315, state: 'DONE', step_type: 'agent_response', text_delta: 'MAIN_REPLY_BEFORE_WAKEUP' },
      });
      emit({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: 325, state: 'DONE', step_type: 'system_message' },
      });
      emit({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: 326, state: 'DONE', step_type: 'agent_response', text_delta: 'E2E_HOL_SURVIVED' },
      });
      emit({
        event: 'result',
        result: { conversation_id: convId, status: 'SUCCESS', response: 'PRE_TOOL_NARRATION\\nMAIN_REPLY_BEFORE_WAKEUP\\nE2E_HOL_SURVIVED' },
      });
      process.exit(0);
    }
  }, 600);
} else if (currentLine.includes('true-hang-with-noise')) {
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 400,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
    },
  });
  // Create a 0-byte schedule timer log (must NOT count as activity).
  fs.writeFileSync(path.join(tasksDir, 'task-401.log'), '', 'utf8');
  // Spawn a stubborn descendant ignoring SIGTERM to ensure full process-group cleanup on timeout.
  const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 500);'], {
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(process.cwd(), 'hung-descendant.pid'), String(descendant.pid));
  fs.writeFileSync(path.join(process.cwd(), 'hung-agy.pid'), String(process.pid));
  setInterval(() => {}, 500);
} else {
  emit({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: 500, state: 'DONE', step_type: 'agent_response', text_delta: 'RECOVERY_OK' },
  });
  emit({
    event: 'result',
    result: { conversation_id: convId, status: 'SUCCESS', response: 'RECOVERY_OK' },
  });
  process.exit(0);
}
`;

test('Antigravity E2E: survives head-of-line blocked stdout by default while opt-in idle timeout still aborts true stalls and reaps orphans', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-activity-e2e-'));
  const brainDir = path.join(dir, 'brain');
  const workDir = path.join(dir, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });

  // Pre-seed resumed session historical files (must NOT cause false keepalive during an opt-in idle hang).
  const mainLogs = path.join(brainDir, CONV_MAIN, '.system_generated', 'logs');
  const mainTasks = path.join(brainDir, CONV_MAIN, '.system_generated', 'tasks');
  const otherLogs = path.join(brainDir, CONV_OTHER, '.system_generated', 'logs');
  const otherTasks = path.join(brainDir, CONV_OTHER, '.system_generated', 'tasks');
  fs.mkdirSync(mainLogs, { recursive: true });
  fs.mkdirSync(mainTasks, { recursive: true });
  fs.mkdirSync(otherLogs, { recursive: true });
  fs.mkdirSync(otherTasks, { recursive: true });
  fs.writeFileSync(path.join(mainLogs, 'transcript.jsonl'), '{"step_index":100,"type":"USER_INPUT"}\n', 'utf8');
  fs.writeFileSync(path.join(mainTasks, 'task-100.log'), 'historical completed output\n', 'utf8');

  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
    path.join(root, 'apps/cli/src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
  ]);
  const agyBin = path.join(dir, 'agy');
  fs.writeFileSync(agyBin, fakeAgyScript, { mode: 0o700 });

  const port = freePort();
  const serverUrl = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: dir + path.delimiter + (process.env.PATH ?? ''),
    BUBAI_URL: serverUrl,
    BUBAI_TOKEN: 'fixture-token',
    BUBAI_CONFIG_DIR: dir,
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    BUBAI_ANTIGRAVITY_BRAIN_DIR: brainDir,
  };
  delete env.BUBAI_TURN_IDLE_TIMEOUT_MS;
  delete env.BUBAI_TURN_HEARTBEAT_MS;

  const serverCmd = resolveServerCommand();
  const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
    cwd: dir,
    env: {
      ...env,
      PORT: String(port),
      BUBAI_BIND_HOST: '127.0.0.1',
      DATABASE_URL: '',
      BOTMUX_DISABLED: 'true',
      BUBAI_AUTH_REQUIRED: 'false',
      BETTER_AUTH_URL: serverUrl,
      BETTER_AUTH_SECRET: 'local-agy-activity-e2e-secret-forty-characters',
      NODE_ENV: 'test',
      BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '',
      BUBAI_BOT_TOKEN: 'fixture-token',
    },
    stdout: Bun.file(path.join(dir, 'server.log')),
    stderr: Bun.file(path.join(dir, 'server.stderr')),
  });

  async function bubWithEnv(extraEnv: Record<string, string>, ...args: string[]) {
    const invocation = crypto.randomUUID();
    const outFile = path.join(dir, invocation + '.stdout');
    const errFile = path.join(dir, invocation + '.stderr');
    const p = Bun.spawn(['node', bundle, ...args], {
      env: { ...env, ...extraEnv },
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await p.exited;
    const out = fs.readFileSync(outFile, 'utf8');
    const err = fs.readFileSync(errFile, 'utf8');
    if (code) throw new Error(err || out);
    return out;
  }
  const bub = (...args: string[]) => bubWithEnv({}, ...args);

  const sdk = new BubaiClient({ baseUrl: serverUrl });
  let ws: ReturnType<typeof sdk.connectWebSocket> | undefined;
  let noiseTimer: ReturnType<typeof setInterval> | undefined;

  try {
    await until(
      () => {
        if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
        return fetch(serverUrl + '/healthz').then(
          (r) => r.ok,
          () => false,
        );
      },
      'server startup',
      75_000,
    );

    const userId = 'u-owner';
    const { channel } = await sdk.createChannel({ name: 'agy-activity-room', userId });
    await sdk.updateChannelSettings(channel.id, { userId, replyMode: 'always_channel' });
    const startArgs = [
      'start',
      '--cli',
      'antigravity',
      '--cwd',
      workDir,
      '--name',
      'AgyE2E',
      '--channel',
      channel.id,
      '--turn-mode',
      'serial',
    ];
    await bub(...startArgs);

    let open = false;
    ws = sdk.connectWebSocket({
      userId,
      onStateChange: (state) => {
        open = state === 'open';
      },
    });
    await until(() => open, 'ws connected');

    const send = (text: string) =>
      ws!.send({
        type: 'message.send',
        payload: {
          senderId: userId,
          channelId: channel.id,
          content: '@AgyE2E ' + text,
        },
      });

    const waitCard = (label: string, pred: (m: ChatMessage) => boolean, timeout = 25_000) =>
      until(
        async () => (await sdk.getChannelMessages(channel.id)).messages.find((m) => m.card && pred(m)),
        label,
        timeout,
        250,
      );

    // 1) REAL REGRESSION (default config: idle-stall kill disabled): head-of-line blocked stdout for 5.4s
    //    must complete cleanly without killing the active Antigravity turn, strip pre-tool narration into
    //    commentary, and preserve post-tool main reply across background system_message wakeups.
    send('hol-blocked-active');
    const survived = await waitCard(
      'head-of-line blocked turn completes without idle timeout',
      (m) => m.card?.status === 'completed' && m.content.includes('E2E_HOL_SURVIVED'),
      25_000,
    );
    expect(survived.card?.status).toBe('completed');
    expect(survived.content).toBe('MAIN_REPLY_BEFORE_WAKEUP\n\nE2E_HOL_SURVIVED');
    expect(survived.content).not.toContain('PRE_TOOL_NARRATION');

    // 2) OPT-IN IDLE GUARD COUNTER-EXAMPLE: restarting the daemon with explicit BUBAI_TURN_IDLE_TIMEOUT_MS=2600
    //    MUST still abort a truly hung turn even while an unrelated conversation writes constantly and while
    //    stale historical logs + a 0-byte timer log exist in the active conversation.
    await bub('stop');
    await bubWithEnv(
      { BUBAI_TURN_IDLE_TIMEOUT_MS: '2600', BUBAI_TURN_HEARTBEAT_MS: '250' },
      ...startArgs,
    );

    let otherWrites = 0;
    noiseTimer = setInterval(() => {
      otherWrites += 1;
      fs.appendFileSync(path.join(otherLogs, 'transcript.jsonl'), `{"step_index":${otherWrites}}\n`, 'utf8');
      fs.appendFileSync(path.join(otherTasks, 'task-999.log'), `unrelated output ${otherWrites}\n`, 'utf8');
    }, 150);

    send('true-hang-with-noise');
    const descendantPidFile = path.join(workDir, 'hung-descendant.pid');
    const agyPidFile = path.join(workDir, 'hung-agy.pid');
    await until(() => fs.existsSync(descendantPidFile) && fs.existsSync(agyPidFile), 'hung agy & descendant spawned', 12_000);
    const hungAgyPid = Number(fs.readFileSync(agyPidFile, 'utf8').trim());
    const hungDescendantPid = Number(fs.readFileSync(descendantPidFile, 'utf8').trim());
    expect(hungAgyPid).toBeGreaterThan(0);
    expect(hungDescendantPid).toBeGreaterThan(0);

    // Queue follow-up turn in the same serial channel while Turn 2 is hung
    send('recovery-after-hang');

    const timedOut = await waitCard(
      'truly hung turn aborts with idle timeout despite unrelated session noise',
      (m) => m.card?.status === 'timeout',
      15_000,
    );
    expect(timedOut.content).toContain('no agent activity');
    expect(otherWrites).toBeGreaterThanOrEqual(5);

    // Hung agy and its SIGTERM-ignoring descendant must both be terminated (zero orphan process leak)
    await until(() => !isPidAlive(hungAgyPid) && !isPidAlive(hungDescendantPid), 'hung process group terminated', 8_000);
    expect(isPidAlive(hungAgyPid)).toBe(false);
    expect(isPidAlive(hungDescendantPid)).toBe(false);

    // Queued Turn 3 must immediately unblock and complete normally
    const recovered = await waitCard(
      'queued recovery turn completes after hung turn aborts',
      (m) => m.card?.status === 'completed' && m.content === 'RECOVERY_OK',
      15_000,
    );
    expect(recovered.card?.status).toBe('completed');
  } finally {
    if (noiseTimer) clearInterval(noiseTimer);
    ws?.close();
    await bub('stop').catch(() => {});
    server.kill();
    await server.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

const installedAgy = runLiveAgy ? resolveInstalledAgy() : undefined;

test.skipIf(!installedAgy)(
  'Antigravity LIVE E2E (real agy binary): survives long background task by default AND aborts true silent hang under opt-in idle timeout',
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-agy-live-e2e-'));
    const bundle = path.join(dir, 'bub.mjs');
    execFileSync(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
      path.join(root, 'apps/cli/src/index.ts'),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--outfile=' + bundle,
    ]);

    const port = freePort();
    const serverUrl = `http://127.0.0.1:${port}`;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      BUBAI_URL: serverUrl,
      BUBAI_TOKEN: 'live-agy-token',
      BUBAI_CONFIG_DIR: dir,
      BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    };
    delete env.BUBAI_TURN_IDLE_TIMEOUT_MS;
    delete env.BUBAI_TURN_HEARTBEAT_MS;

    const serverCmd = resolveServerCommand();
    const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
      cwd: dir,
      env: {
        ...env,
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATABASE_URL: '',
        BOTMUX_DISABLED: 'true',
        BUBAI_AUTH_REQUIRED: 'false',
        BETTER_AUTH_URL: serverUrl,
        BETTER_AUTH_SECRET: 'local-live-agy-e2e-secret-forty-characters',
        NODE_ENV: 'test',
        BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
        BUBAI_BOT_TOKEN: 'live-agy-token',
      },
      stdout: Bun.file(path.join(dir, 'server.log')),
      stderr: Bun.file(path.join(dir, 'server.stderr')),
    });

    async function bubWithEnv(extraEnv: Record<string, string>, ...args: string[]) {
      const invocation = crypto.randomUUID();
      const outFile = path.join(dir, invocation + '.stdout');
      const errFile = path.join(dir, invocation + '.stderr');
      const p = Bun.spawn(['node', bundle, ...args], {
        env: { ...env, ...extraEnv },
        stdout: Bun.file(outFile),
        stderr: Bun.file(errFile),
      });
      const code = await p.exited;
      const out = fs.readFileSync(outFile, 'utf8');
      const err = fs.readFileSync(errFile, 'utf8');
      if (code) throw new Error(err || out);
      return out;
    }
    const bub = (...args: string[]) => bubWithEnv({}, ...args);

    const sdk = new BubaiClient({ baseUrl: serverUrl });
    let ws: ReturnType<typeof sdk.connectWebSocket> | undefined;

    try {
      await until(
        () => {
          if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
          return fetch(serverUrl + '/healthz').then(
            (r) => r.ok,
            () => false,
          );
        },
        'live server startup',
        75_000,
      );

      const userId = 'u-owner';
      const { channel } = await sdk.createChannel({ name: 'live-agy-room', userId });
      await sdk.updateChannelSettings(channel.id, { userId, replyMode: 'always_channel' });
      const liveStartArgs = [
        'start',
        '--cli',
        'antigravity',
        '--cwd',
        root,
        '--name',
        'LiveAgy',
        '--permission',
        'full-access',
        '--reasoning-effort',
        'low',
        '--channel',
        channel.id,
        '--turn-mode',
        'serial',
      ];
      await bub(...liveStartArgs);

      let open = false;
      ws = sdk.connectWebSocket({
        userId,
        onStateChange: (state) => {
          open = state === 'open';
        },
      });
      await until(() => open, 'live ws connected');

      const send = (text: string) =>
        ws!.send({
          type: 'message.send',
          payload: {
            senderId: userId,
            channelId: channel.id,
            content: '@LiveAgy ' + text,
          },
        });

      const waitCard = (label: string, pred: (m: ChatMessage) => boolean, timeout = 60_000) =>
        until(
          async () => (await sdk.getChannelMessages(channel.id)).messages.find((m) => m.card && pred(m)),
          label,
          timeout,
          500,
        );

      // Live Case A (default config: idle-stall disabled): 22-second active background command must succeed via real agy
      send(
        'Run this exact shell command via run_command with WaitMsBeforeAsync=500 so it backgrounds immediately: `for i in $(seq 1 22); do echo live-tick-$i; sleep 1; done; echo LIVE_DONE`. Immediately reply WAITING and stop calling tools until notified. Once notified it finished, reply LIVE_AGY_CONFIRMED.',
      );
      const okCard = await waitCard(
        'live agy active background task completes',
        (m) => m.card?.status === 'completed' || m.card?.status === 'timeout' || m.card?.status === 'failed',
        85_000,
      );
      if (okCard.card?.status !== 'completed') {
        const bridgeLog = fs.existsSync(path.join(dir, 'bridge.log'))
          ? fs.readFileSync(path.join(dir, 'bridge.log'), 'utf8').slice(-2000)
          : '';
        throw new Error(`Expected live agy active turn to complete, got ${JSON.stringify(okCard.card)}: ${okCard.content}\nbridge.log:\n${bridgeLog}`);
      }
      expect(okCard.content).toContain('LIVE_AGY_CONFIRMED');

      // Live Case B (opt-in BUBAI_TURN_IDLE_TIMEOUT_MS=12000): truly silent 35s hang must abort cleanly with timeout
      await bub('stop');
      await bubWithEnv(
        { BUBAI_TURN_IDLE_TIMEOUT_MS: '12000', BUBAI_TURN_HEARTBEAT_MS: '1000' },
        ...liveStartArgs,
      );
      send(
        'Run this exact silent command via run_command with WaitMsBeforeAsync=500 so it backgrounds immediately: `sleep 35`. Do not call schedule or any other tool; just stop calling tools and wait.',
      );
      const timeoutCard = await waitCard(
        'live agy silent hang still aborts on idle timeout',
        (m) => m.id !== okCard.id && (m.card?.status === 'timeout' || m.card?.status === 'completed' || m.card?.status === 'failed'),
        55_000,
      );
      expect(timeoutCard.card?.status).toBe('timeout');
      expect(timeoutCard.content).toContain('no agent activity');
    } finally {
      ws?.close();
      await bub('stop').catch(() => {});
      server.kill();
      await server.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  160_000,
);
