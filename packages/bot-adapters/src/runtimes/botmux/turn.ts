import { setTimeout as delay } from 'node:timers/promises';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import { isRetryable } from '../../transports/gateway/gateway.js';
import type { TurnContext } from '../../transports/gateway/provider.js';
import type { PendingTurn, TurnCompletion, TurnJournal } from '../../transports/gateway/turn-journal.js';
import { openSessions } from '../cli/sessions.js';
import {
  describeBotmuxTurnFailure,
  isIdleLocalAntigravitySession,
  isLocalAntigravitySession,
  isLocalBotmuxEndpoint,
  readAntigravityTurnOutcome,
  type BotmuxBot,
  type BotmuxClient,
  type BotmuxSession,
  type LocalCodexTurn,
  type TriggerResponse,
} from './client/index.js';
import { readTurnProgress } from './progress/index.js';

export interface BotmuxTurnOptions {
  pollMs?: number;
  turnTimeoutMs?: number;
  stateDir?: string;
  sessionScope?: string;
}

// Older journals omitted createdAt and stored only the original 30-minute deadline.
const LEGACY_TURN_DURATION_MS = 30 * 60_000;
const RESULT_NOT_FOUND_GRACE_MS = 10_000;
const TRANSCRIPT_POLL_MS = 5_000;
const TIMED_OUT: TurnCompletion = { content: '等待 Botmux 回复超时', status: 'timeout' };

function pollStartTime(turn: Extract<PendingTurn, { stage: 'poll' }>): number {
  return turn.createdAt ?? Math.min(turn.acceptedAt, (turn.deadline ?? Infinity) - LEGACY_TURN_DURATION_MS);
}

async function terminalResult(result: TriggerResponse, localCodexTurn?: LocalCodexTurn): Promise<TurnCompletion | undefined> {
  if (result.state === 'completed') {
    const content = typeof result.output?.content === 'string' ? result.output.content.trim() : '';
    return { content: content || '（任务已完成，无文本输出）', status: 'completed' };
  }
  if (result.state === 'failed') {
    return { content: await describeBotmuxTurnFailure(result, localCodexTurn), status: 'failed' };
  }
  if (result.state === 'interrupted') {
    return { content: result.error || `Botmux turn ${result.state}`, status: result.state };
  }
}

function rejectedSession(result: TriggerResponse, sessionId: string): boolean {
  if (result.ok || result.state) return false;
  // Botmux currently reports the reason only in the error text. A session
  // starting a worker or waiting in the queue can still accept this turn later.
  return result.errorCode === 'session_not_found' || (
    result.errorCode === 'session_not_runnable' &&
    result.error === `target session ${sessionId} is not runnable (durable_owner); preserving its opening prompt`
  );
}

export function createBotmuxTurns(
  botmux: BotmuxClient,
  bots: BotmuxBot[],
  journal: TurnJournal,
  options: BotmuxTurnOptions,
  signal: AbortSignal,
) {
  const pollMs = options.pollMs ?? 500;
  const turnTimeoutMs = options.turnTimeoutMs;
  const sessionBindings = new Map<string, string>();
  const persistedSessions = options.stateDir ? openSessions(options.stateDir) : undefined;
  const sessionStorageKey = (bindingKey: string) =>
    `botmux:${options.sessionScope ?? botmux.getEndpoint()}:${bindingKey}`;
  const getBoundSession = (bindingKey: string): string | undefined => {
    if (sessionBindings.has(bindingKey)) return sessionBindings.get(bindingKey);
    const saved = persistedSessions?.get(sessionStorageKey(bindingKey));
    if (saved) sessionBindings.set(bindingKey, saved);
    return saved;
  };
  const setBoundSession = (bindingKey: string, sessionId: string) => {
    sessionBindings.set(bindingKey, sessionId);
    persistedSessions?.set(sessionStorageKey(bindingKey), sessionId);
  };
  const clearBoundSession = (bindingKey: string, expectedSessionId?: string) => {
    if (expectedSessionId && getBoundSession(bindingKey) !== expectedSessionId) return;
    sessionBindings.delete(bindingKey);
    persistedSessions?.set(sessionStorageKey(bindingKey));
  };
  const isLocalBotmux = isLocalBotmuxEndpoint(botmux.getEndpoint());
  const localAntigravityBots = new Set(isLocalBotmux
    ? bots.filter((bot) => bot.cliId === 'antigravity').map((bot) => bot.larkAppId)
    : []);

  const prepareTurn = (event: BotTurnRequestedEvent): PendingTurn => {
    const externalBotId = event.externalId || event.botId;
    const bot = bots.find((entry) => entry.larkAppId === externalBotId);
    const bindingKey = `${event.channel.id}:${externalBotId}`;
    const messageId = event.replyTarget.messageId;
    const createdAt = Date.now();
    const attachmentNote = event.triggerMessage.attachments.length > 0
      ? `\n\n[附件]\n${event.triggerMessage.attachments.map((a) => `- ${a.name} (${a.mimeType}, ${a.url})`).join('\n')}`
      : '';

    return {
      stage: 'dispatch',
      messageId,
      agentId: event.botId,
      bindingKey,
      createdAt,
      deadline: turnTimeoutMs === undefined ? undefined : createdAt + turnTimeoutMs,
      request: botmux.buildTurnTrigger({
        botId: externalBotId,
        cliId: bot?.cliId,
        sessionId: getBoundSession(bindingKey),
        idempotencyKey: `bubai:${messageId}`,
        prompt: `${event.triggerMessage.content}${attachmentNote}`,
        senderName: event.triggerMessage.senderName,
        systemPrompt: event.systemPrompt,
        context: {
          channel: event.channel,
          ...(event.threadId ? { threadId: event.threadId } : {}),
          outboundApi: {
            botId: event.botId,
            channelId: event.replyTarget.channelId,
            ...(event.replyTarget.threadId ? { threadId: event.replyTarget.threadId } : {}),
            placeholderMessageId: messageId,
          },
          messages: event.history,
        },
      }),
    };
  };

  const wait = (ms: number) => delay(ms, undefined, { signal });
  const requestSignal = (timeoutMs: number) => AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let canReplayDispatch = false;

  async function checkReplaySupport(botId?: string): Promise<boolean | undefined> {
    if (canReplayDispatch) return true;
    // Older Botmux versions can ignore unknown options. This dry run probes
    // both keys without dispatching a task even when they are ignored.
    const reply = await botmux.submitTrigger({
      source: { type: 'headless' },
      target: { kind: 'turn', botId },
      envelope: { format: 'text', sourceName: 'BubAI', trusted: false, rawText: 'Bridge capability check' },
      options: { asyncReturnSessionId: true, dryRun: true, idempotencyKey: 'probe', turnIdempotencyKey: 'probe' },
    }, requestSignal(10_000)).catch(() => undefined);
    signal.throwIfAborted();
    if (!reply || isRetryable(reply.httpStatus)) return;
    canReplayDispatch = reply.httpStatus === 400 && reply.result.errorCode === 'bad_request' &&
      reply.result.error === 'options.turnIdempotencyKey and options.idempotencyKey are mutually exclusive';
    return canReplayDispatch;
  }

  async function dispatchTurn(
    turn: Extract<PendingTurn, { stage: 'dispatch' }>,
    firstDispatch: boolean,
  ): Promise<Exclude<PendingTurn, { stage: 'dispatch' }>> {
    const { messageId, agentId, bindingKey, createdAt } = turn;
    const deadline = turnTimeoutMs === undefined ? undefined : turn.deadline;
    const identity = { messageId, agentId, bindingKey, createdAt, deadline };
    let request = turn.request;
    let replaying = !firstDispatch;
    let retryMs = 250;

    while (deadline === undefined || Date.now() < deadline) {
      signal.throwIfAborted();
      const replaySupported = !replaying || await checkReplaySupport(request.target.botId);
      if (replaySupported === false) {
        return {
          ...identity,
          stage: 'deliver',
          completion: { content: '无法确认 Botmux 是否已接单。当前 Botmux 版本不支持安全重试。', status: 'failed' },
        };
      }
      const reply = replaySupported && (deadline === undefined || Date.now() < deadline)
        ? await botmux.submitTrigger(request, requestSignal(10_000)).catch(() => undefined)
        : undefined;
      signal.throwIfAborted();
      replaying = true;
      const previousSession = request.target.sessionId;
      // Botmux can wrap a definite pre-delivery rejection in HTTP 500.
      // For an unknown outcome, retain the original session and idempotency key.
      if (previousSession && reply && rejectedSession(reply.result, previousSession)) {
        clearBoundSession(bindingKey, previousSession);
        const { sessionId: _, ...target } = request.target;
        const { turnIdempotencyKey, ...triggerOptions } = request.options ?? {};
        request = { ...request, target, options: { ...triggerOptions, idempotencyKey: turnIdempotencyKey } };
        journal.save({ ...identity, stage: 'dispatch', request });
        replaying = false;
        continue;
      }
      if (reply && !isRetryable(reply.httpStatus)) {
        const { result } = reply;
        const completion = await terminalResult(result);
        signal.throwIfAborted();
        const sessionId = result.target?.sessionId || result.async?.sessionId || previousSession;
        const triggerId = result.triggerId;
        if (sessionId && triggerId && (result.ok || completion)) {
          return { ...identity, stage: 'poll', sessionId, triggerId, acceptedAt: Date.now() };
        }
        if (completion || !result.ok) {
          return {
            ...identity,
            stage: 'deliver',
            completion: completion ?? {
              content: result.error || `Botmux dispatch failed (HTTP ${reply.httpStatus})`,
              status: 'failed',
            },
          };
        }
      }

      await wait(Math.min(retryMs, Math.max(0, (deadline ?? Infinity) - Date.now())));
      retryMs = Math.min(retryMs * 2, 5_000);
    }

    return { ...identity, stage: 'deliver', completion: TIMED_OUT };
  }

  let sessionsLookup: { checkedAt: number; sessions: Promise<BotmuxSession[]> } | undefined;

  async function recoverAntigravityTurn(
    turn: Extract<PendingTurn, { stage: 'poll' }>,
    channelId: string,
    runtimeBotId: string,
  ): Promise<TurnCompletion | undefined> {
    const now = Date.now();
    if (!sessionsLookup || now - sessionsLookup.checkedAt >= TRANSCRIPT_POLL_MS) {
      sessionsLookup = { checkedAt: now, sessions: botmux.getSessions() };
    }
    const session = (await sessionsLookup.sessions).find((item) => item.sessionId === turn.sessionId);
    if (!session || !isLocalAntigravitySession(session, runtimeBotId)) return;
    const sessionIdle = isIdleLocalAntigravitySession(session, runtimeBotId);
    signal.throwIfAborted();
    const outcome = await readAntigravityTurnOutcome({
      triggerId: turn.triggerId,
      channelId,
      botId: turn.agentId,
      placeholderMessageId: turn.messageId,
      createdAt: new Date(pollStartTime(turn)),
      requireSealedTurn: !sessionIdle,
    });
    if (outcome?.status === 'completed') return outcome;
    if (sessionIdle && outcome?.status === 'no_reply' && !session.backgroundTaskCount && !session.busySinceAt) {
      return { content: '会话已返回空闲，本轮未生成回复', status: 'failed' };
    }
  }

  async function waitForResult(
    turn: Extract<PendingTurn, { stage: 'poll' }>,
    publish: TurnContext['progress'],
  ): Promise<TurnCompletion> {
    const { messageId, agentId, sessionId, triggerId, acceptedAt } = turn;
    const deadline = turnTimeoutMs === undefined ? undefined : turn.deadline;
    const adapterMeta = { adapter: 'bubai-cli-botmux', sessionId, triggerId };
    const separator = turn.bindingKey.indexOf(':');
    const channelId = turn.bindingKey.slice(0, separator);
    const runtimeBotId = turn.bindingKey.slice(separator + 1);
    const bot = bots.find((entry) => entry.larkAppId === runtimeBotId);
    const createdAt = new Date(pollStartTime(turn));
    const readsLocalTranscript = separator > 0 && localAntigravityBots.has(runtimeBotId);
    const readsLocalProgress = separator > 0 && isLocalBotmux;
    const localCodexTurn = readsLocalProgress && (bot?.cliId === 'codex' || bot?.cliId === 'codex-app')
      ? { triggerId, botId: agentId, channelId, placeholderMessageId: messageId, createdAt }
      : undefined;
    let nextTranscriptCheck = acceptedAt + RESULT_NOT_FOUND_GRACE_MS;
    const syncProgress = async () => {
      if (!readsLocalProgress) return;
      const progress = await readTurnProgress({
        cliId: bot?.cliId,
        triggerId,
        botId: agentId,
        channelId,
        sessionId,
        createdAt,
      }).catch(() => undefined);
      signal.throwIfAborted();
      if (progress) await publish(progress);
    };

    for (;;) {
      signal.throwIfAborted();
      const result = await botmux.pollTriggerResult(sessionId, triggerId, requestSignal(10_000)).catch(() => undefined);
      signal.throwIfAborted();
      const completion = result && await terminalResult(result, localCodexTurn);
      signal.throwIfAborted();
      if (completion) {
        await syncProgress();
        return { ...completion, adapterMeta };
      }

      if (result?.state === 'not_found' && Date.now() - acceptedAt >= RESULT_NOT_FOUND_GRACE_MS) {
        await syncProgress();
        return { content: 'Botmux 未找到本轮执行记录', status: 'failed', adapterMeta };
      }
      if (result?.state === 'running' && readsLocalTranscript && Date.now() >= nextTranscriptCheck) {
        nextTranscriptCheck = Date.now() + TRANSCRIPT_POLL_MS;
        const recovered = await recoverAntigravityTurn(turn, channelId, runtimeBotId).catch(() => undefined);
        signal.throwIfAborted();
        if (recovered) {
          await syncProgress();
          return { ...recovered, adapterMeta };
        }
      }
      await syncProgress();
      const remaining = (deadline ?? Infinity) - Date.now();
      if (remaining <= 0) return { ...TIMED_OUT, adapterMeta };
      await wait(Math.min(pollMs, remaining));
    }
  }

  return {
    prepareTurn,
    async executeTurn({ initial, event, progress }: TurnContext) {
      let turn = initial;
      if (turn.stage === 'dispatch') {
        turn = await dispatchTurn(turn, Boolean(event));
        signal.throwIfAborted();
        journal.save(turn);
      }
      if (turn.stage === 'poll') {
        setBoundSession(turn.bindingKey, turn.sessionId);
        return waitForResult(turn, progress);
      }
      if (turn.stage === 'deliver') return turn.completion;
      throw new Error('Unexpected Botmux turn stage');
    },
  };
}
