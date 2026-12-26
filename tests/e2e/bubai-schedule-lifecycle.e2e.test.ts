import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BubaiClient,
  type AgentSchedule,
  type BotTurnRequestedEvent,
} from '../../packages/chat-client/src/index';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';

async function until<T>(read: () => T | undefined | Promise<T | undefined>, description: string, timeout = 15_000, pollMs = 50): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(pollMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function findFreePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop();
  return port;
}

// These tests exercise the actual scheduler, database transactions, HTTP APIs and
// gateway. The controllable bot deliberately holds/completes turns; no model is used.
test('schedule runs settle with their real turns, claim once, and retry offline reminders without consuming them', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-schedule-lifecycle-'));
  const port = findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const command = resolveServerCommand();
  const startServer = (timeoutMs = 10_000) => Bun.spawn([command.command, ...command.args], {
    cwd: dataDir,
    env: {
      ...process.env,
      DATABASE_URL: '', PORT: String(port), BETTER_AUTH_URL: baseUrl,
      BUBAI_AUTH_REQUIRED: 'true', BOTMUX_DISABLED: 'true', BUBAI_BOT_TOKEN: '',
      BUBAI_ASYNC_PUSH: '1', BUBAI_SCHEDULE_MIN_INTERVAL_SEC: '1',
      BUBAI_BOT_TURN_TIMEOUT_MS: String(timeoutMs), BUBAI_BOT_TURN_MAX_DURATION_MS: '0',
      CLOUDFLARE_ACCOUNT_ID: '', CLOUDFLARE_EMAIL_API_TOKEN: '', EMAIL_FROM: '',
      NODE_ENV: 'development',
    },
    stdout: Bun.file(path.join(dataDir, 'server.out')),
    stderr: Bun.file(path.join(dataDir, 'server.err')),
  });
  let server = startServer();
  async function waitForServer() {
    await until(async () => {
      if (server.exitCode !== null) throw new Error(fs.readFileSync(path.join(dataDir, 'server.err'), 'utf8'));
      return await fetch(`${baseUrl}/healthz`).then((r) => r.ok || undefined).catch(() => undefined);
    }, 'test server', 75_000);
  }
  let gateway: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let placeholderGateway: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let chat: ReturnType<BubaiClient['connectWebSocket']> | undefined;

  try {
    await waitForServer();
    const signedIn = await registerTestUser(baseUrl, 'schedule-lifecycle@example.com', 'Owner', 'Password123!',
      () => fs.readFileSync(path.join(dataDir, 'server.out'), 'utf8'));
    const identity = await signedIn.json() as { token?: string; user: { id: string } };
    const token = signedIn.headers.get('set-auth-token') ?? identity.token;
    if (!signedIn.ok || !token) throw new Error(`Sign-in failed (${signedIn.status})`);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: baseUrl };
    const org = await fetch(`${baseUrl}/api/auth/organization/create`, {
      method: 'POST', headers, body: JSON.stringify({ name: 'Schedule lifecycle', slug: 'schedule-lifecycle' }),
    });
    expect(org.status).toBe(200);
    const { id: organizationId } = await org.json() as { id: string };
    const active = await fetch(`${baseUrl}/api/auth/organization/set-active`, {
      method: 'POST', headers, body: JSON.stringify({ organizationId }),
    });
    expect(active.status).toBe(200);
    const owner = new BubaiClient({ baseUrl, token });
    const { channel } = await owner.createChannel({ name: 'schedule-lifecycle' });
    const asyncAgent = await owner.provisionAgent({ name: 'Async schedule bot', channelId: channel.id, issueKey: true });
    const placeholderAgent = await owner.provisionAgent({ name: 'Placeholder schedule bot', channelId: channel.id, issueKey: true });
    if (!asyncAgent.apiKey || !placeholderAgent.apiKey) throw new Error('Bot keys not issued');
    const bot = new BubaiClient({ baseUrl, token: asyncAgent.apiKey });
    const placeholderBot = new BubaiClient({ baseUrl, token: placeholderAgent.apiKey });
    const requests: BotTurnRequestedEvent[] = [];
    const placeholderRequests: BotTurnRequestedEvent[] = [];
    const updates: AgentSchedule[] = [];
    const scheduleProgressEvents: Array<{ scheduleId: string; turnId: string; channelId: string; activeLabel?: string }> = [];
    const workingEvents: Array<{ turnId: string; channelId: string }> = [];
    const idleEvents: Array<{ turnId: string; channelId: string }> = [];
    const createdMessageIds: string[] = [];
    const updatedMessageIds: string[] = [];

    async function connectAsyncBot() {
      let registered = false;
      gateway = bot.connectBotGateway({
        agents: [{ id: asyncAgent.agent.id, name: asyncAgent.agent.name, capabilities: ['async_push'] }],
        onWelcome: () => { registered = true; },
        onTurnRequested: (event) => { requests.push(event); },
      });
      await until(() => registered || undefined, 'async gateway registration');
    }
    await connectAsyncBot();
    let placeholderRegistered = false;
    placeholderGateway = placeholderBot.connectBotGateway({
      agents: [{ id: placeholderAgent.agent.id, name: placeholderAgent.agent.name }],
      onWelcome: () => { placeholderRegistered = true; },
      onTurnRequested: (event) => { placeholderRequests.push(event); },
    });
    await until(() => placeholderRegistered || undefined, 'placeholder gateway registration');
    let chatOpen = false;
    chat = owner.connectWebSocket({
      userId: identity.user.id,
      onStateChange: (state) => { chatOpen = state === 'open'; },
      onEvent: (event) => {
        // The wire payload carries the complete schedule under `schedule`.
        const update = event as unknown as {
          type: string;
          payload?: {
            schedule?: AgentSchedule;
            scheduleId?: string;
            progress?: { activeLabel?: string };
            turnId?: string;
            channelId?: string;
            id?: string;
          };
        };
        if (update.type === 'schedule.updated' && update.payload?.schedule) updates.push(update.payload.schedule);
        if (update.type === 'schedule.progress' && update.payload?.scheduleId && update.payload?.turnId && update.payload?.channelId) {
          scheduleProgressEvents.push({
            scheduleId: update.payload.scheduleId,
            turnId: update.payload.turnId,
            channelId: update.payload.channelId,
            activeLabel: update.payload.progress?.activeLabel,
          });
        }
        if (update.type === 'agent.working' && update.payload?.turnId && update.payload?.channelId) {
          workingEvents.push({ turnId: update.payload.turnId, channelId: update.payload.channelId });
        }
        if (update.type === 'agent.idle' && update.payload?.turnId && update.payload?.channelId) {
          idleEvents.push({ turnId: update.payload.turnId, channelId: update.payload.channelId });
        }
        if (update.type === 'message.created' && update.payload?.id) {
          createdMessageIds.push(update.payload.id);
        }
        if (update.type === 'message.updated' && update.payload?.id) {
          updatedMessageIds.push(update.payload.id);
        }
      },
    });
    await until(() => chatOpen || undefined, 'chat websocket');

    async function readSchedule(id: string) {
      const { schedules } = await owner.listChannelSchedules(channel.id);
      const schedule = schedules.find((item) => item.id === id);
      if (!schedule) throw new Error(`Schedule ${id} missing`);
      return schedule;
    }
    async function createInterval(title: string, botId = asyncAgent.agent.id, silent = false) {
      const { schedule } = await owner.createChannelSchedule(channel.id, {
        botId, title, prompt: title, scheduleKind: 'interval', intervalSec: 3600, silent,
      });
      return schedule;
    }
    async function requested(turnId: string | undefined, collection = requests) {
      if (!turnId) throw new Error('Dispatch did not return a turn ID');
      return until(() => collection.find((event) => event.turnId === turnId), 'gateway turn request');
    }

    // A gateway acknowledgement is not a successful execution.
    const pending = await createInterval('Hold until real completion');
    const dispatched = await owner.runScheduleNow(pending.id);
    expect(dispatched.status).toBe('dispatched');
    const pendingTurn = await requested(dispatched.turnId);
    expect(pendingTurn.outboundApi.asyncPush).toBe(true);
    await until(
      () => workingEvents.find((item) => item.turnId === pendingTurn.turnId),
      'non-silent agent.working broadcast',
    );
    const pendingRuns = (await owner.listScheduleRuns(pending.id)).runs;
    expect(pendingRuns).toHaveLength(1);
    expect(pendingRuns[0]).toMatchObject({ status: 'running', finishedAt: null, turnId: pendingTurn.turnId });
    expect((await readSchedule(pending.id)).lastRunStatus).toBe('running');
    expect((await owner.runScheduleNow(pending.id)).status).not.toBe('dispatched');
    expect((await readSchedule(pending.id)).runCount).toBe(1);

    const completions = await Promise.all([
      bot.completeBotTurn(pendingTurn.replyTarget.messageId, { content: 'Actual result', status: 'completed' }),
      bot.completeBotTurn(pendingTurn.replyTarget.messageId, { content: 'Actual result', status: 'completed' }),
    ]);
    expect(completions.map((result) => result.settled).sort()).toEqual([false, true]);
    const completedRun = (await owner.listScheduleRuns(pending.id)).runs[0];
    expect(completedRun).toMatchObject({ status: 'completed', messageId: pendingTurn.replyTarget.messageId });
    expect(completedRun.finishedAt).not.toBeNull();
    expect(new Date(completedRun.finishedAt!).getTime()).toBeGreaterThanOrEqual(new Date(completedRun.startedAt).getTime());
    const newerDispatch = await owner.runScheduleNow(pending.id);
    const newerTurn = await requested(newerDispatch.turnId);
    await bot.completeBotTurn(pendingTurn.replyTarget.messageId, { content: 'Stale failure', status: 'failed' });
    expect(await readSchedule(pending.id)).toMatchObject({
      lastRunStatus: 'running', lastTurnId: newerTurn.turnId, consecutiveFailures: 0, runCount: 2,
    });
    await bot.completeBotTurn(newerTurn.replyTarget.messageId, { content: 'Newer result', status: 'completed' });

    // Separate HTTP requests must contend for one database-backed claim.
    const parallel = await createInterval('Concurrent manual executions');
    const beforeParallel = requests.length;
    const parallelResults = await Promise.all(Array.from({ length: 8 }, () => owner.runScheduleNow(parallel.id)));
    expect(parallelResults.filter((result) => result.status === 'dispatched')).toHaveLength(1);
    const winningResult = parallelResults.find((result) => result.status === 'dispatched')!;
    const parallelTurn = await requested(winningResult.turnId);
    expect(requests.length - beforeParallel).toBe(1);
    expect((await owner.listScheduleRuns(parallel.id)).runs).toHaveLength(1);
    expect((await readSchedule(parallel.id)).runCount).toBe(1);
    await bot.completeBotTurn(parallelTurn.replyTarget.messageId, { content: 'One execution', status: 'completed' });

    // Automatic ticks and a manual request also share the same in-flight claim.
    const beforeAutomatic = requests.length;
    const { schedule: automatic } = await owner.createChannelSchedule(channel.id, {
      botId: asyncAgent.agent.id, title: 'Hold across scheduler ticks', prompt: 'Hold across scheduler ticks',
      scheduleKind: 'interval', intervalSec: 1,
    });
    const automaticTurn = await until(() => requests[beforeAutomatic], 'automatic schedule dispatch');
    await Bun.sleep(2200);
    expect((await owner.runScheduleNow(automatic.id)).status).not.toBe('dispatched');
    expect(await readSchedule(automatic.id)).toMatchObject({ runCount: 1, lastRunStatus: 'running' });
    expect((await owner.listScheduleRuns(automatic.id)).runs).toHaveLength(1);
    expect(requests.length - beforeAutomatic).toBe(1);
    await owner.updateSchedule(automatic.id, { enabled: false });
    await bot.completeBotTurn(automaticTurn.replyTarget.messageId, { content: 'Finished after several ticks', status: 'completed' });

    // Failed model execution, including a timeout, accumulates across dispatches.
    const failing = await createInterval('Failures stop the schedule');
    for (const status of ['failed', 'timeout', 'failed'] as const) {
      const result = await owner.runScheduleNow(failing.id);
      const turn = await requested(result.turnId);
      const previousFailures = (await readSchedule(failing.id)).consecutiveFailures;
      await bot.completeBotTurn(turn.replyTarget.messageId, { content: `Execution ${status}`, status });
      expect((await readSchedule(failing.id)).consecutiveFailures).toBe(previousFailures + 1);
      const replay = await bot.completeBotTurn(turn.replyTarget.messageId, { content: 'Late success', status: 'completed' });
      expect(replay.settled).toBe(false);
      expect((await readSchedule(failing.id)).consecutiveFailures).toBe(previousFailures + 1);
    }
    expect(await readSchedule(failing.id)).toMatchObject({ enabled: false, nextRunAt: null, consecutiveFailures: 3, runCount: 3 });
    const failedRuns = (await owner.listScheduleRuns(failing.id)).runs;
    expect(failedRuns).toHaveLength(3);
    expect(failedRuns.every((run) => run.status === 'failed' && run.finishedAt !== null)).toBe(true);

    // Silent success still settles its run but must not link to an absent message,
    // and non-empty plain text replies must also stay unpersisted without agent.working broadcasts.
    const silent = await createInterval('Silent completion', asyncAgent.agent.id, true);
    const silentDispatch = await owner.runScheduleNow(silent.id);
    const silentTurn = await requested(silentDispatch.turnId);
    await bot.completeBotTurn(silentTurn.replyTarget.messageId, { content: '', status: 'completed' });
    await until(
      () => updates.find((item) => item.id === silent.id && item.lastTurnId === silentTurn.turnId && item.lastRunStatus === 'completed'),
      'silent empty completion schedule broadcast',
    );
    expect((await owner.listScheduleRuns(silent.id)).runs[0]).toMatchObject({ status: 'completed', messageId: null });
    expect((await owner.getChannelMessages(channel.id)).messages.some((message) => message.id === silentTurn.turnId)).toBe(false);
    expect(workingEvents.some((item) => item.turnId === silentTurn.turnId)).toBe(false);

    const silentTextDispatch = await owner.runScheduleNow(silent.id);
    const silentTextTurn = await requested(silentTextDispatch.turnId);
    await bot.sendBotProgress(silentTextTurn.replyTarget.messageId, {
      activeLabel: 'Running silent check',
      toolCount: 1,
      steps: [{ id: 'silent-step-1', kind: 'tool', label: 'Check status', status: 'running' }],
    });
    // Silent scheduled runs suppress agent.working in chat while streaming schedule.progress & REST runningProgress
    await until(
      () => scheduleProgressEvents.find((ev) => ev.scheduleId === silent.id && ev.turnId === silentTextTurn.turnId),
      'silent schedule.progress websocket event',
    );
    const silentDuringRun = await readSchedule(silent.id);
    expect(silentDuringRun.lastRunStatus).toBe('running');
    expect(silentDuringRun.runningProgress).toMatchObject({ activeLabel: 'Running silent check' });
    expect(workingEvents.some((item) => item.turnId === silentTextTurn.turnId)).toBe(false);
    const silentTextCompletion = await bot.completeBotTurn(silentTextTurn.replyTarget.messageId, {
      content: 'Silent check finished with non-empty plain text',
      status: 'completed',
    });
    expect(silentTextCompletion).toMatchObject({ ok: true, settled: true, message: null });
    await until(
      () => updates.find((item) => item.id === silent.id && item.lastTurnId === silentTextTurn.turnId && item.lastRunStatus === 'completed'),
      'silent non-empty completion schedule broadcast',
    );
    expect((await readSchedule(silent.id)).runningProgress).toBeNull();
    expect((await owner.listScheduleRuns(silent.id)).runs[0]).toMatchObject({ status: 'completed', messageId: null });
    const messagesAfterSilentText = (await owner.getChannelMessages(channel.id)).messages;
    expect(messagesAfterSilentText.some((message) => message.id === silentTextTurn.turnId)).toBe(false);
    expect(
      messagesAfterSilentText.some((message) => message.content.includes('Silent check finished with non-empty plain text')),
    ).toBe(false);
    expect(workingEvents.some((item) => item.turnId === silentTextTurn.turnId)).toBe(false);
    expect(idleEvents.some((item) => item.turnId === silentTextTurn.turnId)).toBe(false);
    expect(createdMessageIds).not.toContain(silentTextTurn.turnId);
    expect(updatedMessageIds).not.toContain(silentTextTurn.turnId);

    // The placeholder adapter also settles only on completion, not on dispatch.
    const placeholder = await createInterval('Placeholder completion', placeholderAgent.agent.id);
    const placeholderDispatch = await owner.runScheduleNow(placeholder.id);
    const placeholderTurn = await requested(placeholderDispatch.turnId, placeholderRequests);
    expect(Boolean(placeholderTurn.outboundApi.asyncPush)).toBe(false);
    expect((await owner.listScheduleRuns(placeholder.id)).runs[0].status).toBe('running');
    await placeholderBot.completeBotTurn(placeholderTurn.replyTarget.messageId, { content: 'Placeholder failed', status: 'failed' });
    expect((await owner.listScheduleRuns(placeholder.id)).runs[0]).toMatchObject({ status: 'failed', messageId: placeholderTurn.turnId });
    expect((await readSchedule(placeholder.id)).consecutiveFailures).toBe(1);
    const placeholderRetry = await owner.runScheduleNow(placeholder.id);
    const placeholderRetryTurn = await requested(placeholderRetry.turnId, placeholderRequests);
    expect((await readSchedule(placeholder.id)).consecutiveFailures).toBe(1);
    await placeholderBot.completeBotTurn(placeholderRetryTurn.replyTarget.messageId, { content: 'Recovered', status: 'completed' });
    expect((await readSchedule(placeholder.id)).consecutiveFailures).toBe(0);

    // Existing integrations can settle placeholders through the older endpoints.
    const legacy = await createInterval('Legacy placeholder completion', placeholderAgent.agent.id);
    const legacyFailureDispatch = await owner.runScheduleNow(legacy.id);
    const legacyFailureTurn = await requested(legacyFailureDispatch.turnId, placeholderRequests);
    await placeholderBot.updateBotMessage(legacyFailureTurn.replyTarget.messageId, { status: 'failed', content: 'Legacy error' });
    expect((await owner.listScheduleRuns(legacy.id)).runs[0]).toMatchObject({ status: 'failed', messageId: legacyFailureTurn.turnId });
    expect((await readSchedule(legacy.id)).consecutiveFailures).toBe(1);
    const lateLegacySuccess = await placeholderBot.updateBotMessage(legacyFailureTurn.replyTarget.messageId, { status: 'completed', content: 'Late success' });
    expect(lateLegacySuccess.message.card?.status).toBe('failed');
    const lateLegacyProgress = await placeholderBot.updateBotMessage(legacyFailureTurn.replyTarget.messageId, { status: 'running', summary: 'Late progress' });
    expect(lateLegacyProgress.message.card?.status).toBe('failed');
    expect((await owner.listScheduleRuns(legacy.id)).runs[0].status).toBe('failed');
    expect((await readSchedule(legacy.id)).consecutiveFailures).toBe(1);
    const legacySuccessDispatch = await owner.runScheduleNow(legacy.id);
    const legacySuccessTurn = await requested(legacySuccessDispatch.turnId, placeholderRequests);
    await placeholderBot.sendBotMessage({
      botId: placeholderAgent.agent.id, channelId: channel.id,
      messageId: legacySuccessTurn.replyTarget.messageId, content: 'Legacy reply',
    });
    expect((await owner.listScheduleRuns(legacy.id)).runs[0]).toMatchObject({ status: 'completed', messageId: legacySuccessTurn.turnId });
    expect((await readSchedule(legacy.id)).consecutiveFailures).toBe(0);
    const lateLegacyFailure = await placeholderBot.updateBotMessage(legacySuccessTurn.replyTarget.messageId, { status: 'failed', content: 'Late error' });
    expect(lateLegacyFailure.message.card?.status).toBe('completed');
    expect((await owner.listScheduleRuns(legacy.id)).runs[0].status).toBe('completed');
    expect((await readSchedule(legacy.id)).consecutiveFailures).toBe(0);

    // This timeout is generated by the server, with no terminal request from the bot.
    const timeout = await createInterval('Server-enforced timeout');
    const timeoutDispatch = await owner.runScheduleNow(timeout.id);
    await requested(timeoutDispatch.turnId);
    const placeholderTimeout = await createInterval('Placeholder server timeout', placeholderAgent.agent.id);
    const placeholderTimeoutDispatch = await owner.runScheduleNow(placeholderTimeout.id);
    await requested(placeholderTimeoutDispatch.turnId, placeholderRequests);
    const timeoutRun = await until(async () => {
      const run = (await owner.listScheduleRuns(timeout.id)).runs[0];
      return run?.status === 'failed' ? run : undefined;
    }, 'server timeout settles schedule history', 50_000, 500);
    expect(timeoutRun.finishedAt).not.toBeNull();
    expect((await readSchedule(timeout.id)).consecutiveFailures).toBe(1);
    await until(async () => {
      const run = (await owner.listScheduleRuns(placeholderTimeout.id)).runs[0];
      return run?.status === 'failed' ? run : undefined;
    }, 'placeholder server timeout settles schedule history');
    expect((await readSchedule(placeholderTimeout.id)).consecutiveFailures).toBe(1);

    // A due once task must survive an offline bot and retry automatically online.
    gateway!.close();
    await until(async () => {
      const { agents } = await owner.listAgents();
      return agents.find((agent) => agent.id === asyncAgent.agent.id)?.status === 'offline' || undefined;
    }, 'offline bot presence');
    const beforeOffline = requests.length;
    const { schedule: once } = await owner.createChannelSchedule(channel.id, {
      botId: asyncAgent.agent.id, title: 'Offline reminder', prompt: 'Deliver after reconnect',
      scheduleKind: 'once', runAt: new Date(Date.now() + 1500).toISOString(), maxRuns: 1,
    });
    const skipped = await until(async () => {
      const { runs } = await owner.listScheduleRuns(once.id);
      return runs.find((run) => run.status === 'skipped');
    }, 'offline attempt recorded');
    expect(skipped.error?.toLowerCase()).toContain('offline');
    expect(skipped.finishedAt).not.toBeNull();
    const deferred = await readSchedule(once.id);
    expect(deferred).toMatchObject({ enabled: true, runCount: 0, consecutiveFailures: 0 });
    expect(deferred.nextRunAt).not.toBeNull();
    expect(new Date(deferred.nextRunAt!).getTime()).toBeGreaterThan(new Date(once.runAt!).getTime());
    expect(requests).toHaveLength(beforeOffline);
    await until(() => updates.find((schedule) => schedule.id === once.id && schedule.lastRunStatus === 'skipped'), 'offline retry broadcast');
    await connectAsyncBot();
    const recoveredTurn = await until(() => requests[beforeOffline], 'automatic offline reminder retry', 40_000);
    expect((await readSchedule(once.id)).runCount).toBe(1);
    await bot.completeBotTurn(recoveredTurn.replyTarget.messageId, { content: 'Delivered once after reconnect', status: 'completed' });
    expect(await readSchedule(once.id)).toMatchObject({ enabled: false, nextRunAt: null, runCount: 1, lastRunStatus: 'completed' });
    const onceRuns = (await owner.listScheduleRuns(once.id)).runs;
    expect(onceRuns.filter((run) => run.status === 'completed')).toHaveLength(1);
    expect(onceRuns.filter((run) => run.status === 'skipped')).toHaveLength(1);

    // A process restart loses memory but must retain the database claim and timeout.
    const restart = await createInterval('Restore pending execution after restart');
    const restartDispatch = await owner.runScheduleNow(restart.id);
    const restartTurn = await requested(restartDispatch.turnId);
    gateway!.close();
    placeholderGateway.close();
    chat.close();
    server.kill('SIGTERM');
    await server.exited;
    server = startServer(10_000);
    await waitForServer();
    await connectAsyncBot();
    const beforeRestartManual = requests.length;
    expect((await owner.runScheduleNow(restart.id)).status).not.toBe('dispatched');
    expect(await readSchedule(restart.id)).toMatchObject({ runCount: 1, lastRunStatus: 'running' });
    expect(requests).toHaveLength(beforeRestartManual);
    await until(async () => {
      const run = (await owner.listScheduleRuns(restart.id)).runs[0];
      return run?.status === 'failed' ? run : undefined;
    }, 'persisted turn timeout after process restart', 50_000, 500);
    expect(await readSchedule(restart.id)).toMatchObject({ runCount: 1, consecutiveFailures: 1, lastRunStatus: 'failed' });
    const lateRestartReply = await bot.completeBotTurn(restartTurn.replyTarget.messageId, { content: 'Too late', status: 'completed' });
    expect(lateRestartReply.settled).toBe(false);
    expect((await owner.listScheduleRuns(restart.id)).runs).toHaveLength(1);
  } catch (error) {
    const logs = ['server.out', 'server.err'].map((file) => fs.existsSync(path.join(dataDir, file))
      ? fs.readFileSync(path.join(dataDir, file), 'utf8').slice(-16_000) : '').join('\n');
    throw new Error(`${error instanceof Error ? error.stack : String(error)}\n${logs}`, { cause: error });
  } finally {
    chat?.close();
    gateway?.close();
    placeholderGateway?.close();
    server.kill('SIGTERM');
    await server.exited;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}, 180_000);
