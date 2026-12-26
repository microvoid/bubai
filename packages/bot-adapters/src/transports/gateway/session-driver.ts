import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  AgentRuntimeConfig,
  AgentRuntimePatch,
  BotTurnRequestedEvent,
  BubaiClient,
} from '@bubai/chat-client';
import type { TurnLimiter } from '../../core/process/index.js';
import type {
  CoalescedTurnItem,
  LocalAgentDescriptor,
  LocalRuntimeProvider,
  SteerTurnInput,
  SteerTurnResult,
  ThreadExportRequest,
  ThreadExportResponse,
  TurnContext,
  TurnSettledInfo,
} from './provider.js';
import type { PendingTurn, TurnCompletion } from './turn-journal.js';

export interface TurnBindingKeyOptions {
  /**
   * When `'parallel'` and `mainChannelBusy` is true in a non-DM, non-thread
   * channel, isolate by `replyTarget.messageId` so concurrent main-channel
   * turns can run in parallel without colliding on the channel scope.
   */
  turnMode?: 'parallel' | 'serial';
  mainChannelBusy?: boolean;
}

/**
 * Canonical session binding key shared by both PiBot and external CLI drivers:
 * `JSON.stringify([scope, botId, channelId, sessionScope])`.
 *
 * Threads and DMs always bind to their conversation scope (never split on
 * `mainChannelBusy`) so mid-turn steer and single-inbox coalescing stay intact.
 */
export function buildTurnBindingKey(
  scope: string,
  event: Pick<BotTurnRequestedEvent, 'botId' | 'channel' | 'threadId' | 'replyTarget'>,
  options?: TurnBindingKeyOptions,
): string {
  const threadId = event.replyTarget.threadId || event.threadId || '';
  const sessionScope =
    threadId ||
    (options?.turnMode === 'parallel' &&
    options?.mainChannelBusy &&
    event.channel.kind !== 'dm'
      ? event.replyTarget.messageId
      : '');
  return JSON.stringify([scope, event.botId, event.channel.id, sessionScope]);
}

function sanitizeInlineText(value: string | undefined): string {
  return (value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function stringifyForFence(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

function toIsoTimestamp(value: number | undefined): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined;
}

/**
 * Unified mid-turn live steer prompt formatter shared across drivers.
 * Preserves sender, role, messageId, ISO timestamp, and fence-escaped
 * attachment attribution.
 */
export function formatLiveSteerPrompt(input: SteerTurnInput): string {
  const msg = input.triggerMessage;
  const sender = sanitizeInlineText(msg.senderName) || 'user';
  const role: 'human' | 'agent' = msg.senderRole === 'agent' ? 'agent' : 'human';
  const tsIso = toIsoTimestamp(msg.createdAt ?? input.arrivedAt);
  const meta = [
    role,
    msg.senderId ? `id=${sanitizeInlineText(msg.senderId)}` : '',
    msg.id ? `msg=${sanitizeInlineText(msg.id)}` : '',
    tsIso ? `time=${tsIso}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  const attachments: Array<{
    name: string;
    mimeType: string;
    localPath: string;
    sourceMessageId: string;
  }> = [];
  if (input.localInputPaths.length > 0) {
    for (let i = 0; i < input.localInputPaths.length; i += 1) {
      const localPath = input.localInputPaths[i]!;
      const metaAtt = msg.attachments[i];
      attachments.push({
        name: metaAtt?.name || path.basename(localPath),
        mimeType: metaAtt?.mimeType || 'application/octet-stream',
        localPath,
        sourceMessageId: metaAtt?.sourceMessageId || msg.id,
      });
    }
  }
  const attachmentsBlock = attachments.length
    ? ['<attachments>', stringifyForFence(attachments), '</attachments>'].join('\n')
    : '';
  return [
    `[运行期间收到的实时补充消息] ${sender} (${meta})：`,
    msg.content,
    attachmentsBlock,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Remove trigger messages already included in `coalescedItems` from `history`
 * so follow-up turns do not duplicate coalesced messages in both history and trigger.
 */
export function filterHistoryExcludingCoalesced<T extends { id?: string }>(
  history: readonly T[],
  coalescedItems?: readonly CoalescedTurnItem[],
): T[] {
  if (!coalescedItems?.length) return [...history];
  const coalescedIds = new Set(
    coalescedItems.map((item) => item.triggerMessage.id).filter(Boolean),
  );
  if (!coalescedIds.size) return [...history];
  return history.filter((item) => !(item.id && coalescedIds.has(item.id)));
}

/**
 * Unified plain-text coalesced follow-up prompt formatter for drivers that do
 * not build their own XML-fenced CLI prompt envelope (e.g. PiBot driver).
 */
export function formatCoalescedFollowUpPrompt(
  coalescedItems: readonly CoalescedTurnItem[],
): string {
  return [
    `以下为上一轮执行期间收到的 ${coalescedItems.length} 条补充消息（按到达顺序合并），请一次性完整回应：`,
    ...coalescedItems.map((item, idx) => {
      const sender = sanitizeInlineText(item.triggerMessage.senderName) || 'user';
      const role = item.triggerMessage.senderRole === 'agent' ? 'agent' : 'human';
      const ts = toIsoTimestamp(item.triggerMessage.createdAt);
      const meta = [
        role,
        item.triggerMessage.id ? `msg=${sanitizeInlineText(item.triggerMessage.id)}` : '',
        ts ? `time=${ts}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const header = `[${idx + 1}] ${sender} (${meta}):`;
      const filesLine = item.localInputPaths.length
        ? `Attachments: ${item.localInputPaths.join(', ')}`
        : '';
      return [header, item.triggerMessage.content, filesLine].filter(Boolean).join('\n');
    }),
  ].join('\n\n');
}

export interface GatewayTurnInteractionBridge {
  askPermission(
    params: { question: string; detail?: string },
    signal: AbortSignal,
  ): Promise<'allow_once' | 'reject'>;
  askUser(
    params: {
      title?: string;
      prompt?: string;
      questions: Parameters<BubaiClient['createBotAsk']>[0]['questions'];
    },
    signal: AbortSignal,
  ): Promise<string[][]>;
}

export interface GatewayAskRegistry {
  readonly pendingCount: number;
  answered(event: {
    askId: string;
    permissionOwnerId?: string;
    larkAppId: string;
    selections: string[][];
    by?: string;
  }): void;
  forTurn(ctx: TurnContext): GatewayTurnInteractionBridge | undefined;
}

/**
 * Single interactive Ask/Permission registry shared by PiBot and Direct CLI
 * drivers. Enforces strict `botId === larkAppId` isolation and cleans up on
 * `AbortSignal` cancellation or completion.
 */
export function createGatewayAskRegistry(): GatewayAskRegistry {
  const pending = new Map<string, { bot: string; finish: (selections: string[][]) => void }>();

  return {
    get pendingCount() {
      return pending.size;
    },
    answered(event) {
      const entry = pending.get(event.askId);
      if (entry?.bot === event.larkAppId) {
        entry.finish(event.selections);
      }
    },
    forTurn(ctx) {
      const sdk = ctx.sdk;
      if (!sdk) return undefined;
      const botId = ctx.initial.agentId;
      const messageId = ctx.initial.messageId;

      const awaitAsk = async (
        askId: string,
        signal: AbortSignal,
        dispatch: () => Promise<unknown>,
      ): Promise<string[][]> => {
        signal.throwIfAborted();
        let resolveAnswer!: (selections: string[][]) => void;
        let rejectAnswer!: (err: unknown) => void;
        const answerPromise = new Promise<string[][]>((resolve, reject) => {
          resolveAnswer = resolve;
          rejectAnswer = reject;
        });
        const onAbort = () => rejectAnswer(signal.reason ?? new Error('Aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        pending.set(askId, { bot: botId, finish: resolveAnswer });
        try {
          const send = dispatch();
          return await Promise.race([
            answerPromise,
            send.then(() => answerPromise),
          ]);
        } finally {
          pending.delete(askId);
          signal.removeEventListener('abort', onAbort);
        }
      };

      return {
        async askPermission({ question, detail }, signal) {
          const askId = randomUUID();
          const expiresAt = Math.max(
            Date.now() + 60_000,
            ctx.initial.deadline ?? Date.now() + 5 * 60_000,
          );
          const fullQuestion = detail ? `${question}\n${detail}` : question;
          const selections = await awaitAsk(askId, signal, () =>
            sdk.createToolPermissionAsk(
              messageId,
              { askId, expiresAt, question: fullQuestion },
              signal,
            ),
          );
          const first = selections[0] ?? [];
          return first.includes('allow_once') ? 'allow_once' : 'reject';
        },
        async askUser({ title, prompt, questions }, signal) {
          const askId = randomUUID();
          const expiresAt = Math.max(
            Date.now() + 60_000,
            ctx.initial.deadline ?? Date.now() + 5 * 60_000,
          );
          return await awaitAsk(askId, signal, () =>
            sdk.createBotAsk(
              {
                askId,
                expiresAt,
                agentId: botId,
                sessionId: messageId,
                ...(title !== undefined ? { title } : {}),
                ...(prompt !== undefined ? { prompt } : {}),
                questions,
              },
              signal,
            ),
          );
        },
      };
    },
  };
}

export interface UnifiedTurnHelpers {
  readonly interaction: GatewayTurnInteractionBridge | undefined;
  readonly askRegistry: GatewayAskRegistry;
  filterHistory<T extends { id?: string }>(history: readonly T[]): T[];
  formatCoalescedPrompt(): string | undefined;
}

/**
 * Unified PiBot-aligned session driver contract implemented by both built-in
 * PiBot (`@bubx/agent`) and external CLI drivers (`antigravity` ACP, `codex-app`,
 * `claude-stream`, `pi-rpc`, one-shot CLIs).
 *
 * Exposes the exact 4 PiBot runtime primitives:
 * - `executeTurn` (`prompt`)
 * - `steerTurn` + `drainUnconsumedSteers` + `supportsLiveSteer` (`steer`)
 * - `cancelTurn` (`abort`)
 * - `stop` (`close`)
 */
export interface BotSessionDriver {
  readonly interruptedMessage?: string;
  readonly askRegistry?: GatewayAskRegistry;
  discoverAgents(): Promise<LocalAgentDescriptor[]>;
  prepareTurn(event: BotTurnRequestedEvent): PendingTurn;
  limiterFor?(turn: PendingTurn, event?: BotTurnRequestedEvent): TurnLimiter | undefined;
  supportsLiveSteer?(agentId: string, event?: BotTurnRequestedEvent): boolean;
  supportsReadOnlySidecar?(agentId: string, event?: BotTurnRequestedEvent): boolean;
  steerTurn?(bindingKey: string, input: SteerTurnInput): Promise<SteerTurnResult>;
  drainUnconsumedSteers?(bindingKey: string): string[];
  cancelTurn?(bindingKey: string, reason?: string): Promise<boolean> | boolean;
  executeTurn(
    ctx: TurnContext & { event: BotTurnRequestedEvent },
    helpers: UnifiedTurnHelpers,
  ): Promise<TurnCompletion>;
  onTurnSettled?(info: TurnSettledInfo): void | Promise<void>;
  onRuntimeUpdate?(externalId: string, patch: AgentRuntimePatch): Promise<AgentRuntimeConfig>;
  onThreadExport?(externalId: string, request: ThreadExportRequest): Promise<ThreadExportResponse>;
  stop(): void;
}

/**
 * Single gateway provider adapter bridging any `BotSessionDriver` (PiBot or
 * external CLI) into `startRuntimeBridge` + `GatewayTurnOrchestrator`.
 */
export function createUnifiedSessionProvider(
  driver: BotSessionDriver,
): LocalRuntimeProvider {
  const askRegistry = driver.askRegistry ?? createGatewayAskRegistry();
  const interruptedMessage =
    driver.interruptedMessage ?? 'Turn interrupted by bridge restart';

  return {
    discoverAgents: () => driver.discoverAgents(),
    prepareTurn: (event) => driver.prepareTurn(event),
    ...(driver.limiterFor
      ? { limiterFor: (turn, event) => driver.limiterFor!(turn, event) }
      : {}),
    ...(driver.supportsLiveSteer
      ? {
          supportsLiveSteer: (agentId, event) =>
            driver.supportsLiveSteer!(agentId, event),
        }
      : {}),
    ...(driver.supportsReadOnlySidecar
      ? {
          supportsReadOnlySidecar: (agentId, event) =>
            driver.supportsReadOnlySidecar!(agentId, event),
        }
      : {}),
    ...(driver.steerTurn
      ? {
          trySteerTurn: (bindingKey, input) => driver.steerTurn!(bindingKey, input),
        }
      : {}),
    ...(driver.drainUnconsumedSteers
      ? {
          drainUnconsumedSteers: (bindingKey) =>
            driver.drainUnconsumedSteers!(bindingKey),
        }
      : {}),
    ...(driver.cancelTurn
      ? {
          cancelTurn: (bindingKey, reason) => driver.cancelTurn!(bindingKey, reason),
        }
      : {}),
    onAskAnswered: askRegistry.answered as Parameters<
      BubaiClient['connectBotGateway']
    >[0]['onAskAnswered'],
    ...(driver.onRuntimeUpdate
      ? {
          onRuntimeUpdate: (externalId, patch) =>
            driver.onRuntimeUpdate!(externalId, patch),
        }
      : {}),
    ...(driver.onThreadExport
      ? {
          onThreadExport: (externalId, request) =>
            driver.onThreadExport!(externalId, request),
        }
      : {}),
    async executeTurn(ctx) {
      if (!ctx.event) {
        return {
          status: 'failed',
          content: interruptedMessage,
        };
      }
      const helpers: UnifiedTurnHelpers = {
        interaction: askRegistry.forTurn(ctx),
        askRegistry,
        filterHistory: (history) =>
          filterHistoryExcludingCoalesced(history, ctx.coalescedItems),
        formatCoalescedPrompt: () =>
          ctx.coalescedItems?.length
            ? formatCoalescedFollowUpPrompt(ctx.coalescedItems)
            : undefined,
      };
      return await driver.executeTurn(
        ctx as TurnContext & { event: BotTurnRequestedEvent },
        helpers,
      );
    },
    ...(driver.onTurnSettled
      ? { onTurnSettled: (info) => driver.onTurnSettled!(info) }
      : {}),
    stop: () => driver.stop(),
  };
}
