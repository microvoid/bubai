import { resolveServerCommand } from '../helpers/spawn-server';
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BubaiClient } from '../../packages/chat-client/src';
import { registerTestUser } from './account-mailbox';
import { freePort } from './local-services';

const root = path.resolve(import.meta.dir, '../..');

async function until<T>(fn: () => Promise<T | undefined | false>, label: string, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(60);
  }
  throw new Error('Timed out: ' + label);
}

test('E2E: @Bot periodic progress summary creates server schedule and automatically posts recurring summaries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-schedule-summary-'));
  const bundle = path.join(dir, 'bub.mjs');
  execFileSync(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
    path.join(root, 'apps/cli/src/index.ts'),
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node22',
    '--outfile=' + bundle,
    '--banner:js=import { createRequire as __bubRequire } from "node:module"; const require = __bubRequire(import.meta.url);',
  ]);

  const bubBin = path.join(dir, 'bub');
  fs.writeFileSync(bubBin, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o700 });

  const capturedEnvFile = path.join(dir, 'captured-env.json');
  const scheduleMetaFile = path.join(dir, 'created-schedule.json');

  // Direct CLI fixture:
  // - On the human's "@Summary Bot 每分钟总结一下进度", creates a recurring schedule via `bub schedule add`.
  // - On each server-triggered scheduled turn (`[定时任务 #N ...]`), outputs a progress summary!
  const claudeFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
let reply = 'ok';
if (!prompt.includes('[定时任务 #') && prompt.includes('每分钟总结一下进度')) {
  fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify({
    BUBAI_POST_TOKEN: process.env.BUBAI_POST_TOKEN,
    BUBAI_IPC_SOCKET: process.env.BUBAI_IPC_SOCKET,
  }));
  const out = execFileSync('bub', [
    'schedule', 'add',
    '--every', '2s',
    '--prompt', '总结一下项目进度',
    '--max-runs', '2',
    '--json',
  ], { encoding: 'utf8', env: process.env });
  fs.writeFileSync(${JSON.stringify(scheduleMetaFile)}, out);
  const created = JSON.parse(out).schedule;
  reply = '已创建定时进度总结任务：' + created.id;
} else {
  const match = prompt.match(/\\[定时任务 #(\\d+)/);
  const runNum = match ? match[1] : '?';
  reply = '【定时进度总结 #' + runNum + '】项目进展正常，已完成检查。';
}
console.log(JSON.stringify({ type: 'system', session_id: 'sched-session-1' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: reply, session_id: 'sched-session-1' }));
`;
  const claudeBin = path.join(dir, 'claude');
  fs.writeFileSync(claudeBin, claudeFixture, { mode: 0o700 });

  const port = freePort();
  const serverUrl = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: dir + path.delimiter + (process.env.PATH || ''),
    BUBAI_URL: serverUrl,
    BUBAI_CONFIG_DIR: dir,
    BOTMUX_ENDPOINT: 'http://127.0.0.1:1',
    S3_BUCKET: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
  };
  delete env.BUBAI_TURN_CONTEXT_FILE;
  delete env.BUBAI_POST_TOKEN;
  delete env.BUBAI_IPC_SOCKET;

  const serverCmd = resolveServerCommand();
  const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
    cwd: dir,
    env: {
      ...env,
      PORT: String(port),
      BUBAI_BIND_HOST: '127.0.0.1',
      DATABASE_URL: '',
      BOTMUX_DISABLED: 'true',
      BUBAI_AUTH_REQUIRED: 'true',
      BUBAI_SCHEDULE_MIN_INTERVAL_SEC: '1',
      BETTER_AUTH_URL: serverUrl,
      BETTER_AUTH_SECRET: 'schedule-summary-e2e-secret-forty-characters',
      NODE_ENV: 'test',
      BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '', BUBAI_BOT_TOKEN: '',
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
    const out = fs.readFileSync(outFile, 'utf8');
    const err = fs.readFileSync(errFile, 'utf8');
    return { code, out, err };
  }

  let ws: ReturnType<BubaiClient['connectWebSocket']> | undefined;
  try {
    await until(
      () => {
        if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8'));
        return fetch(serverUrl + '/healthz').then((r) => r.ok, () => false);
      },
      'server startup',
      75_000,
    );

    const signup = await registerTestUser(
      serverUrl,
      'sched-owner@example.test',
      'Schedule Owner',
      'Password123!',
      () => fs.readFileSync(path.join(dir, 'server.log'), 'utf8'),
    );
    expect(signup.status).toBe(200);
    const identity = (await signup.json()) as { token?: string; user: { id: string } };
    const token = signup.headers.get('set-auth-token') ?? identity.token;
    expect(token).toBeTruthy();
    env.BUBAI_TOKEN = token!;
    const userId = identity.user.id;

    const authHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Origin: serverUrl };
    const createdOrg = await fetch(serverUrl + '/api/auth/organization/create', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Schedule E2E', slug: 'schedule-e2e' }),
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
    const channel = (await owner.createChannel({ name: 'progress-room', createdByUserId: userId })).channel;

    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl, token, userId }));
    const addRes = await runBub([
      'agent', 'add', '--cli', 'claude',
      '--name', 'Summary Bot',
      '--cwd', dir,
      '--channel', channel.id,
      '--permission', 'full-access',
    ]);
    if (addRes.code !== 0) throw new Error(addRes.err || addRes.out);

    await until(async () => {
      const st = await runBub(['status', '--json']);
      if (st.code !== 0) return false;
      return JSON.parse(st.out).bridge?.state === 'online';
    }, 'bridge online', 20_000);

    let wsOpen = false;
    const wsScheduleEvents: Array<{ type: string; scheduleId: string }> = [];
    ws = owner.connectWebSocket({
      userId,
      onStateChange: (s) => { if (s === 'open') wsOpen = true; },
      onEvent: (evt) => {
        if (evt.type === 'schedule.updated') {
          wsScheduleEvents.push({ type: evt.type, scheduleId: evt.payload.schedule.id });
        } else if (evt.type === 'schedule.deleted') {
          wsScheduleEvents.push({ type: evt.type, scheduleId: evt.payload.scheduleId });
        }
      },
    });
    await until(async () => wsOpen, 'ws open');

    // User asks: "@Summary Bot 每分钟总结一下进度"
    ws.send({
      type: 'message.send',
      payload: {
        messageId: crypto.randomUUID(),
        channelId: channel.id,
        senderId: userId,
        content: '@Summary Bot 每分钟总结一下进度',
      },
    });

    // Wait for initial acknowledgement + 2 automated scheduled progress summaries!
    const allMsgs = await until(async () => {
      const { messages } = await owner.getChannelMessages(channel.id, userId);
      const hasAck = messages.some((m) => m.content.includes('已创建定时进度总结任务'));
      const hasRun1 = messages.some((m) => m.content.includes('【定时进度总结 #1】'));
      const hasRun2 = messages.some((m) => m.content.includes('【定时进度总结 #2】'));
      return hasAck && hasRun1 && hasRun2 ? messages : false;
    }, 'ack + 2 periodic progress summaries', 30_000);

    expect(allMsgs.some((m) => m.content.includes('【定时进度总结 #1】'))).toBe(true);
    expect(allMsgs.some((m) => m.content.includes('【定时进度总结 #2】'))).toBe(true);

    // Verify the schedule auto-disabled after maxRuns=2 and test 1m parsing + pause/resume/remove
    const turnEnv = JSON.parse(fs.readFileSync(capturedEnvFile, 'utf8'));
    const listRes = await runBub(['schedule', 'list', '--json'], turnEnv);
    expect(listRes.code).toBe(0);
    const listed = JSON.parse(listRes.out).schedules as Array<{ id: string; enabled: boolean; runCount: number }>;
    expect(listed.length).toBe(1);
    expect(listed[0]!.runCount).toBe(2);
    expect(listed[0]!.enabled).toBe(false);

    // Verify `--every 1m` parses to 60s and supports pause / resume / remove
    const oneMinRes = await runBub(
      ['schedule', 'add', '--every', '1m', '--prompt', '每分钟总结项目进度', '--json'],
      turnEnv,
    );
    expect(oneMinRes.code).toBe(0);
    const oneMinSchedule = JSON.parse(oneMinRes.out).schedule;
    expect(oneMinSchedule.intervalSec).toBe(60);
    expect(oneMinSchedule.enabled).toBe(true);

    const pauseRes = await runBub(['schedule', 'pause', oneMinSchedule.id, '--json'], turnEnv);
    expect(pauseRes.code).toBe(0);
    expect(JSON.parse(pauseRes.out).schedule.enabled).toBe(false);

    const resumeRes = await runBub(['schedule', 'resume', oneMinSchedule.id, '--json'], turnEnv);
    expect(resumeRes.code).toBe(0);
    expect(JSON.parse(resumeRes.out).schedule.enabled).toBe(true);

    const removeRes = await runBub(['schedule', 'remove', oneMinSchedule.id, '--json'], turnEnv);
    expect(removeRes.code).toBe(0);
    expect(JSON.parse(removeRes.out).ok).toBe(true);

    // Verify 5-field cron + IANA timezone + in-place update
    const cronRes = await runBub(
      ['schedule', 'add', '--cron', '0 9 * * *', '--tz', 'Asia/Shanghai', '--prompt', '每日早报', '--json'],
      turnEnv,
    );
    expect(cronRes.code).toBe(0);
    const cronSchedule = JSON.parse(cronRes.out).schedule;
    expect(cronSchedule.scheduleKind).toBe('cron');
    expect(cronSchedule.cronExpr).toBe('0 9 * * *');
    expect(cronSchedule.timezone).toBe('Asia/Shanghai');
    expect(cronSchedule.nextRunAt).toMatch(/T01:00:00\.000Z$/);

    const updateCronRes = await runBub(
      ['schedule', 'update', cronSchedule.id, '--cron', '30 10 * * 1-5', '--tz', 'UTC', '--prompt', '工作日早报', '--json'],
      turnEnv,
    );
    expect(updateCronRes.code).toBe(0);
    const updatedCron = JSON.parse(updateCronRes.out).schedule;
    expect(updatedCron.cronExpr).toBe('30 10 * * 1-5');
    expect(updatedCron.timezone).toBe('UTC');
    expect(updatedCron.prompt).toBe('工作日早报');
    expect(updatedCron.nextRunAt).toMatch(/T10:30:00\.000Z$/);

    await runBub(['schedule', 'remove', cronSchedule.id, '--json'], turnEnv);

    // Verify one-shot reminder (--in 2s) auto-fires once, auto-disables, and rejects expired resume
    const onceRes = await runBub(
      ['schedule', 'add', '--in', '2s', '--prompt', '一次性提醒：检查发布进度', '--json'],
      turnEnv,
    );
    expect(onceRes.code).toBe(0);
    const onceSchedule = JSON.parse(onceRes.out).schedule;
    expect(onceSchedule.scheduleKind).toBe('once');
    expect(onceSchedule.maxRuns).toBe(1);
    expect(typeof onceSchedule.runAt).toBe('string');

    await until(async () => {
      const check = await runBub(['schedule', 'list', '--json'], turnEnv);
      if (check.code !== 0) return false;
      const items = JSON.parse(check.out).schedules as Array<{ id: string; enabled: boolean; runCount: number; nextRunAt: string | null }>;
      const found = items.find((item) => item.id === onceSchedule.id);
      return Boolean(found && found.runCount === 1 && found.enabled === false && found.nextRunAt === null);
    }, 'one-shot reminder auto-fired and disabled', 15_000);

    // Resuming an already-expired one-shot reminder must fail
    const resumeExpired = await runBub(['schedule', 'resume', onceSchedule.id, '--json'], turnEnv);
    expect(resumeExpired.code).not.toBe(0);

    // Verify future --at reminder can be paused and resumed cleanly
    const futureAt = new Date(Date.now() + 3_600_000).toISOString();
    const atRes = await runBub(
      ['schedule', 'add', '--at', futureAt, '--prompt', '定点提醒', '--json'],
      turnEnv,
    );
    expect(atRes.code).toBe(0);
    const atSchedule = JSON.parse(atRes.out).schedule;
    expect(atSchedule.scheduleKind).toBe('once');
    const pauseAt = await runBub(['schedule', 'pause', atSchedule.id, '--json'], turnEnv);
    expect(pauseAt.code).toBe(0);
    const resumeAt = await runBub(['schedule', 'resume', atSchedule.id, '--json'], turnEnv);
    expect(resumeAt.code).toBe(0);
    expect(JSON.parse(resumeAt.out).schedule.enabled).toBe(true);
    expect(JSON.parse(resumeAt.out).schedule.nextRunAt).toBe(atSchedule.runAt);
    await runBub(['schedule', 'remove', atSchedule.id, '--json'], turnEnv);

    // Verify human REST API (channel schedules, agent schedules, runs history, create/update/run/delete)
    // and WebSocket schedule.updated / schedule.deleted events
    const createdMeta = JSON.parse(fs.readFileSync(scheduleMetaFile, 'utf8')).schedule as {
      id: string;
      botId: string;
    };
    const { schedules: channelSchedules } = await owner.listChannelSchedules(channel.id);
    expect(channelSchedules.some((s) => s.id === createdMeta.id)).toBe(true);

    const { schedules: agentSchedules } = await owner.listAgentSchedules(createdMeta.botId);
    expect(agentSchedules.some((s) => s.id === createdMeta.id)).toBe(true);

    const { runs } = await owner.listScheduleRuns(createdMeta.id, 20);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(runs.some((r) => r.status === 'completed')).toBe(true);

    const { schedule: humanCreated } = await owner.createChannelSchedule(channel.id, {
      botId: createdMeta.botId,
      title: '人类端每日早报',
      prompt: '总结今日计划',
      scheduleKind: 'cron',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
    });
    expect(humanCreated.title).toBe('人类端每日早报');
    expect(humanCreated.scheduleKind).toBe('cron');
    expect(humanCreated.cronExpr).toBe('0 9 * * 1-5');

    const { schedule: humanUpdated } = await owner.updateSchedule(humanCreated.id, {
      enabled: false,
      title: '人类端每日早报（暂停）',
    });
    expect(humanUpdated.enabled).toBe(false);
    expect(humanUpdated.title).toBe('人类端每日早报（暂停）');

    await owner.runScheduleNow(humanCreated.id);
    await until(async () => {
      const { runs: manualRuns } = await owner.listScheduleRuns(humanCreated.id, 10);
      return manualRuns.length >= 1;
    }, 'human runScheduleNow persisted run history', 15_000);

    await owner.deleteSchedule(humanCreated.id);

    await until(async () => {
      const hasUpdated = wsScheduleEvents.some(
        (e) => e.type === 'schedule.updated' && e.scheduleId === humanCreated.id,
      );
      const hasDeleted = wsScheduleEvents.some(
        (e) => e.type === 'schedule.deleted' && e.scheduleId === humanCreated.id,
      );
      return hasUpdated && hasDeleted;
    }, 'WS schedule.updated & schedule.deleted events received', 10_000);
  } catch (err) {
    const stderr = fs.existsSync(path.join(dir, 'server.stderr'))
      ? fs.readFileSync(path.join(dir, 'server.stderr'), 'utf8')
      : '';
    const stdout = fs.existsSync(path.join(dir, 'server.log'))
      ? fs.readFileSync(path.join(dir, 'server.log'), 'utf8')
      : '';
    console.error('--- SERVER STDERR ---\n' + stderr.slice(-4000));
    console.error('--- SERVER LOG ---\n' + stdout.slice(-2000));
    throw err;
  } finally {
    await runBub(['stop']).catch(() => {});
    ws?.close();
    server.kill();
    await server.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
