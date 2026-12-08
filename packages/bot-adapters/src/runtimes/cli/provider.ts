import { TurnLimiter } from '../../core/process/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { normalizeServerUrl } from '@bubai/chat-client';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import {
  buildHydrationPrompt, DirectSessionPool, executeCli, initialCliInstructions, isBusyCliSession, isMissingCliSession,
} from './execute.js';
import { explicitGatewayToken, startRuntimeBridge } from '../../transports/gateway/gateway.js';
import type { GatewayOptions, LocalAgentDescriptor, TurnContext } from '../../transports/gateway/provider.js';
import { openTurnJournal } from '../../transports/gateway/turn-journal.js';
import type { DirectRuntimeOptions, WorkspaceMode } from './options.js';
import type { CliAgent, CliExecutionOptions, CliInteractionBridge, ToolHydrationSpec, TurnMode } from './types.js';
import { openSessions } from './sessions.js';
import { loadOrCreatePostSecret, signPostToken } from './post-token.js';
import {
  applyAgentRuntimePatch,
  buildAgentRuntimeSchema,
  discoverLocalModelOptionsAsync,
  getCachedDiscoveredModelOptions,
  isDiscoveredModelCacheStale,
  projectPublicAgentRuntime,
  RUNTIME_CONFIG_CAPABILITY,
} from './runtime-schema.js';
import { detectGitRepoRoot, resolveTurnWorkspace, WorkspaceTracker } from './worktree.js';

export interface DirectCliAgentConfig extends CliAgent {
  externalId: string;
  name: string;
}

export type DirectBridgeOptions = GatewayOptions & Pick<CliExecutionOptions, 'workerCommand' | 'turnWorkerCommand'> & {
  /** Local daemon Unix socket path used by `bub chat post` for proactive messages. */
  postSocketPath?: string;
  /** Lifetime in ms for each turn's scoped BUBAI_POST_TOKEN (defaults to 2h). */
  postTokenTtlMs?: number;
  /** Distinct turn journal backend scope when multiple Direct bridges run concurrently with distinct channel bindings. */
  journalBackendId?: string;
  /** Shared tracker for concurrent active turns per git repository (used by worktree-auto). */
  workspaceTracker?: WorkspaceTracker;
  /** Optional persistence hook invoked before hot-reconfiguring runtime settings on remote update. */
  onPersistAgentRuntime?: (
    externalId: string,
    runtime: DirectRuntimeOptions | undefined,
  ) => Promise<void> | void;
};

function executionConfigSignature(agent: DirectCliAgentConfig): string {
  return JSON.stringify([
    agent.cliId,
    agent.executable ?? null,
    agent.workingDir,
    agent.permissionMode,
    agent.runtime ?? null,
    agent.agent ?? null,
    agent.hydration ?? null,
  ]);
}

function descriptorFor(agent: DirectCliAgentConfig): LocalAgentDescriptor {
  const defaultDesc = agent.hydration
    ? `Hydrated CLI tool (${path.basename(agent.hydration.bin)}) via ${agent.cliId}`
    : undefined;
  const isGitRepo = Boolean(detectGitRepoRoot(agent.workingDir));
  const runtimeSchema = buildAgentRuntimeSchema(agent.cliId, {
    mutable: true,
    includeLocalCache: true,
    executable: agent.executable,
    isGitRepo,
  });
  const capabilities = [
    'progress_steps',
    'interactive_ask',
    ...(runtimeSchema.fields.length > 0 ? [RUNTIME_CONFIG_CAPABILITY] : []),
  ];
  return {
    id: agent.externalId,
    name: agent.name,
    cliId: agent.cliId,
    workingDir: agent.workingDir,
    description: agent.agent?.description ?? defaultDesc,
    systemPrompt: agent.agent?.systemPrompt,
    capabilities,
    runtime: projectPublicAgentRuntime(agent.runtime),
    runtimeSchema,
  };
}

function createDirectAskRegistry() {
  const pending = new Map<string, { bot: string; finish: (selections: string[][]) => void }>();

  return {
    answered(event: {
      askId: string;
      permissionOwnerId?: string;
      larkAppId: string;
      selections: string[][];
      by?: string;
    }) {
      const entry = pending.get(event.askId);
      if (entry?.bot === event.larkAppId) {
        entry.finish(event.selections);
      }
    },
    forTurn(ctx: TurnContext): CliInteractionBridge | undefined {
      const sdk = ctx.sdk;
      if (!sdk) return undefined;
      const botId = ctx.initial.agentId;
      const messageId = ctx.initial.messageId;

      return {
        async askPermission({ question, detail }, signal) {
          signal.throwIfAborted();
          const askId = randomUUID();
          const expiresAt = Math.max(Date.now() + 60_000, ctx.initial.deadline ?? Date.now() + 5 * 60_000);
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
            const fullQuestion = detail ? `${question}\n${detail}` : question;
            const send = sdk.createToolPermissionAsk(
              messageId,
              { askId, expiresAt, question: fullQuestion },
              signal,
            );
            const selections = await Promise.race([
              answerPromise,
              send.then(() => answerPromise),
            ]);
            const first = selections[0] ?? [];
            return first.includes('allow_once') ? 'allow_once' : 'reject';
          } finally {
            pending.delete(askId);
            signal.removeEventListener('abort', onAbort);
          }
        },
        async askUser({ title, prompt, questions }, signal) {
          signal.throwIfAborted();
          const askId = randomUUID();
          const expiresAt = Math.max(Date.now() + 60_000, ctx.initial.deadline ?? Date.now() + 5 * 60_000);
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
            const send = sdk.createBotAsk(
              {
                askId,
                expiresAt,
                agentId: botId,
                sessionId: messageId,
                title,
                prompt,
                questions,
              },
              signal,
            );
            return await Promise.race([
              answerPromise,
              send.then(() => answerPromise),
            ]);
          } finally {
            pending.delete(askId);
            signal.removeEventListener('abort', onAbort);
          }
        },
      };
    },
  };
}

export function directInstructions(
  profile: DirectCliAgentConfig['agent'],
  serverRole: string | undefined,
  botTokenOnly: boolean,
  hydration?: ToolHydrationSpec,
) {
  // User provisioning syncs the role to Bubai, where later UI edits are authoritative.
  // A scoped bot token can only announce descriptive metadata; apply its local role here.
  const role = botTokenOnly ? profile?.systemPrompt ?? serverRole : serverRole;
  const skills = profile?.skills;
  const skillHint = skills?.length
    ? 'Use these skills when applicable and available locally: ' + skills.join(', ')
    : '';
  const hydrationGuide = buildHydrationPrompt(hydration);
  return [role, skillHint, hydrationGuide].filter(Boolean).join('\n\n');
}

export function directTurnBindingKey(
  scope: string,
  event: BotTurnRequestedEvent,
  turnMode: TurnMode = 'parallel',
  mainChannelBusy = false,
): string {
  const threadId = event.replyTarget.threadId || event.threadId || '';
  const sessionScope =
    threadId || (turnMode === 'parallel' && mainChannelBusy ? event.replyTarget.messageId : '');
  return JSON.stringify([scope, event.botId, event.channel.id, sessionScope]);
}

export interface DirectTurnWorkspaceHint {
  workingDir: string;
  mode: WorkspaceMode;
  branch?: string;
  inherited?: boolean;
}

export function buildDirectTurnPrompt(
  event: BotTurnRequestedEvent,
  cli: DirectCliAgentConfig['cliId'],
  resume: boolean,
  inputs?: string[],
  canProactivePost = false,
  lastSeenMessageId?: string,
  workspaceHint?: DirectTurnWorkspaceHint,
) {
  const { content, attachments, senderName } = event.triggerMessage;
  const message = [
    content,
    ...(inputs ?? attachments.map((item) => `[附件] ${item.name} (${item.mimeType}) ${item.url}`)),
  ]
    .filter(Boolean)
    .join('\n');

  const trimmedSystemPrompt = !resume ? event.systemPrompt?.trim() : undefined;
  const initialGuide = !resume ? initialCliInstructions(cli, canProactivePost) : '';
  const threadId = event.replyTarget.threadId || event.threadId;
  const channelParts = [
    `频道: ${event.channel.name} (${event.channel.kind})`,
    event.channel.topic?.trim() ? `主题: ${event.channel.topic.trim()}` : '',
    threadId ? `话题: ${threadId}` : '',
  ].filter(Boolean);

  let effectiveHistory = event.history;
  if (resume && lastSeenMessageId) {
    const cursorIdx = event.history.findIndex((item) => item.id === lastSeenMessageId);
    if (cursorIdx >= 0) {
      effectiveHistory = event.history.slice(cursorIdx + 1);
    }
  }
  const serializedHistory = effectiveHistory.map(({ sender, role, content: itemContent }) => ({
    sender,
    role,
    content: itemContent,
  }));

  const historyBlock = serializedHistory.length
    ? [
        '会话历史仅供理解上下文，请根据下面的最新消息回复。',
        '如果最新消息只是在呼叫你，同一人紧接在前面有尚未得到回复的提问，请接着回答。',
        `[近期会话历史]\n${JSON.stringify(serializedHistory)}`,
      ].join('\n')
    : '';

  const senderHeader = senderName?.trim()
    ? `用户 ${senderName.trim()} 发送了消息：\n${message}`
    : message;

  const workspaceLine = workspaceHint
    ? `[工作区] ${workspaceHint.workingDir} (mode: ${workspaceHint.mode}, branch: ${workspaceHint.branch ?? 'HEAD'}${workspaceHint.inherited ? ', inherited' : ''})`
    : '';

  return [
    trimmedSystemPrompt ? `[Agent System Prompt]\n${trimmedSystemPrompt}` : '',
    initialGuide,
    `[会话上下文] ${channelParts.join(' | ')}`,
    workspaceLine,
    historyBlock,
    senderHeader,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function startDirectBridge(
  options: DirectBridgeOptions,
  agents: DirectCliAgentConfig[],
  concurrency = 10,
  timeoutMs?: number,
) {
  const scope = normalizeServerUrl(options.serverUrl);
  const journal = openTurnJournal(scope, options.journalBackendId ?? 'direct', options.stateDir);
  const sessions = openSessions(options.stateDir);
  const asks = createDirectAskRegistry();
  const sessionPool = new DirectSessionPool();
  const workspaceTracker = options.workspaceTracker ?? new WorkspaceTracker();
  const postSecret = options.postSocketPath ? loadOrCreatePostSecret(options.stateDir) : undefined;
  const botTokenOnly = Boolean(explicitGatewayToken(options));
  const configs = new Map(agents.map(agent => [agent.externalId, agent]));
  const agentLimiters = new Map<string, { concurrency: number; limiter: TurnLimiter }>();
  const discoveryAbort = new AbortController();
  const inFlightModelDiscoveries = new Set<string>();
  let reconfigureQueue = Promise.resolve();
  let bridgePromise!: Promise<Awaited<ReturnType<typeof startRuntimeBridge>>>;

  const enqueueReconfigure = <T>(fn: () => Promise<T>): Promise<T> => {
    const pending = reconfigureQueue.then(fn, fn);
    reconfigureQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };

  // Populate dynamic CLI model lists (e.g. `agy models`) asynchronously so startup,
  // reconfigure, and reconnect never block, then re-announce only when the list changes.
  const scheduleAsyncModelDiscovery = (targetAgents: Iterable<DirectCliAgentConfig>) => {
    if (discoveryAbort.signal.aborted) return;
    const targets = new Map<string, DirectCliAgentConfig>();
    for (const agent of targetAgents) {
      if (agent.cliId !== 'antigravity') continue;
      if (!isDiscoveredModelCacheStale(agent.cliId, agent.executable)) continue;
      const key = `${agent.cliId}:${agent.executable ?? ''}`;
      if (inFlightModelDiscoveries.has(key) || targets.has(key)) continue;
      targets.set(key, agent);
    }
    for (const [key, sample] of targets) {
      inFlightModelDiscoveries.add(key);
      const previousModels = getCachedDiscoveredModelOptions(sample.cliId, sample.executable);
      void discoverLocalModelOptionsAsync(sample.cliId, {
        executable: sample.executable,
        signal: discoveryAbort.signal,
      })
        .then(async (discovered) => {
          if (discoveryAbort.signal.aborted || discovered.length === 0) return;
          if (JSON.stringify(discovered) === JSON.stringify(previousModels)) return;
          const resolvedBridge = await bridgePromise;
          for (const current of configs.values()) {
            if (discoveryAbort.signal.aborted) return;
            if (
              current.cliId !== sample.cliId ||
              (current.executable ?? '') !== (sample.executable ?? '')
            ) {
              continue;
            }
            await enqueueReconfigure(async () => {
              if (discoveryAbort.signal.aborted) return;
              const latest = configs.get(current.externalId);
              if (
                !latest ||
                latest.cliId !== sample.cliId ||
                (latest.executable ?? '') !== (sample.executable ?? '')
              ) {
                return;
              }
              await resolvedBridge.refreshAgent(descriptorFor(latest));
            });
          }
        })
        .catch(() => {
          // Best-effort model discovery; fall back to cached or static presets.
        })
        .finally(() => {
          inFlightModelDiscoveries.delete(key);
        });
    }
  };

  const runReconfigure = async (
    next: DirectCliAgentConfig,
    opts?: { sendHello?: boolean },
  ) => {
    const previous = configs.get(next.externalId);
    if (!previous) throw new Error('Unknown local agent: ' + next.externalId);
    const before = descriptorFor(previous);
    const after = descriptorFor(next);
    configs.set(next.externalId, next);
    if (executionConfigSignature(previous) !== executionConfigSignature(next)) {
      sessionPool.evictMatching(
        (key) => key.startsWith(JSON.stringify([next.externalId]).slice(0, -1)),
        { deferInFlight: true },
      );
    }
    if (next.concurrency !== previous.concurrency) {
      agentLimiters.delete(next.externalId);
    }
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      const resolvedBridge = await bridgePromise;
      await resolvedBridge.refreshAgent(after, opts);
    }
    if (next.cliId === 'antigravity' && isDiscoveredModelCacheStale(next.cliId, next.executable)) {
      scheduleAsyncModelDiscovery([next]);
    }
  };
  const limiterForAgent = (agentId: string) => {
    const agent = configs.get(agentId);
    const limit = agent?.concurrency ?? concurrency;
    const key = agent?.externalId ?? agentId;
    const cached = agentLimiters.get(key);
    if (cached && cached.concurrency === limit) return cached.limiter;
    const limiter = new TurnLimiter(limit);
    agentLimiters.set(key, { concurrency: limit, limiter });
    return limiter;
  };
  bridgePromise = startRuntimeBridge(
    {
      ...options,
      limiter: options.limiter ?? new TurnLimiter(concurrency),
      onReady: (info) => {
        scheduleAsyncModelDiscovery(configs.values());
        options.onReady?.(info);
      },
    },
    {
      async discoverAgents() {
        return agents.map(descriptorFor);
      },
      onAskAnswered: asks.answered,
      async onRuntimeUpdate(externalId, patch) {
        return await enqueueReconfigure(async () => {
          const current = configs.get(externalId);
          if (!current) {
            throw new Error(`Unknown local agent: ${externalId}`);
          }
          const nextRuntime = applyAgentRuntimePatch(current.cliId, current.runtime, patch);
          await options.onPersistAgentRuntime?.(externalId, nextRuntime);
          const updated: DirectCliAgentConfig = { ...current };
          if (nextRuntime) {
            updated.runtime = nextRuntime;
          } else {
            delete updated.runtime;
          }
          await runReconfigure(updated, { sendHello: false });
          return projectPublicAgentRuntime(nextRuntime);
        });
      },
      prepareTurn(event) {
        const agentKey = event.externalId || event.botId;
        const agent = configs.get(agentKey);
        const turnMode = agent?.turnMode ?? 'parallel';
        const mainKey = directTurnBindingKey(scope, event, 'serial');
        const mainChannelBusy =
          !event.replyTarget.threadId &&
          !event.threadId &&
          turnMode === 'parallel' &&
          limiterForAgent(agentKey).isBusy(mainKey);
        const effectiveTimeout = agent?.timeoutMs ?? timeoutMs;
        return {
          stage: 'direct',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: directTurnBindingKey(scope, event, turnMode, mainChannelBusy),
          timeoutMs: effectiveTimeout,
        };
      },
      limiterFor(turn, event) {
        return limiterForAgent(event?.externalId || event?.botId || turn.agentId);
      },
      async executeTurn(ctx) {
        const { initial, event, progress, files, signal } = ctx;
        if (!event) return { status: 'failed', content: '本地 CLI 进程因重启已中断' };
        const { bindingKey } = initial;
        const agent = configs.get(event.externalId || event.botId);
        if (!agent) throw new Error('Unknown local agent');
        if (!signal) throw new Error('Missing turn signal');
        signal.throwIfAborted();
        const logDiagnostic = (diag: { level: string; message: string }) => {
          if (diag.level !== 'info') {
            console.warn(`[bubai-direct-diag] ${agent.cliId} (${agent.name}): ${diag.message}`);
          }
        };
        const resolvedWorkspace = await resolveTurnWorkspace({
          agent,
          scopeKey: bindingKey,
          stateDir: options.stateDir,
          tracker: workspaceTracker,
          onDiagnostic: logDiagnostic,
        });
        const releaseWorkspace = resolvedWorkspace.commonGitDir
          ? workspaceTracker.acquire(resolvedWorkspace.commonGitDir)
          : undefined;
        try {
          const effectiveAgent: DirectCliAgentConfig =
            resolvedWorkspace.workingDir !== agent.workingDir
              ? { ...agent, workingDir: resolvedWorkspace.workingDir }
              : agent;
          const instructions = directInstructions(
            effectiveAgent.agent,
            event.systemPrompt,
            botTokenOnly,
            effectiveAgent.hydration,
          );
          // A resumed CLI can retain the previous session's model, persona and permissions.
          // Start with the supplied conversation history whenever those settings change.
          const revision = createHash('sha256').update(JSON.stringify([
            effectiveAgent.cliId, effectiveAgent.executable, effectiveAgent.workingDir, effectiveAgent.permissionMode, effectiveAgent.runtime, instructions,
            ...(effectiveAgent.hydration ? [effectiveAgent.hydration] : []),
          ])).digest('hex');
          const sessionEntry = sessions.getEntry(
            bindingKey,
            revision,
            !effectiveAgent.runtime && !effectiveAgent.agent && !effectiveAgent.hydration && !instructions,
          );
          const session = sessionEntry?.session;
          const lastSeenMessageId = sessionEntry?.lastMessageId;
          const turnThreadId = event.replyTarget.threadId || event.threadId;
          const hasPostIpc = Boolean(options.postSocketPath && postSecret);
          const turnEnv: Record<string, string> = {
            BUBAI_BOT_ID: event.botId,
            BUBAI_CHANNEL_ID: event.channel.id,
            ...(turnThreadId ? { BUBAI_THREAD_ID: turnThreadId } : {}),
            BUBAI_TURN_ID: event.replyTarget.messageId,
            BUBAI_ACTIVE_WORKDIR: effectiveAgent.workingDir,
            ...(hasPostIpc
              ? {
                  BUBAI_IPC_SOCKET: options.postSocketPath!,
                  BUBAI_POST_TOKEN: signPostToken(
                    postSecret!,
                    {
                      botId: event.botId,
                      channelId: event.channel.id,
                      ...(turnThreadId ? { threadId: turnThreadId } : {}),
                      turnId: event.replyTarget.messageId,
                      activeWorkdir: effectiveAgent.workingDir,
                    },
                    options.postTokenTtlMs,
                  ),
                }
              : {}),
          };
          const sessionPoolKey = JSON.stringify([effectiveAgent.externalId, bindingKey, revision]);
          const interaction = asks.forTurn(ctx);
          const workspaceHint: DirectTurnWorkspaceHint | undefined = resolvedWorkspace.isWorktree
            ? {
                workingDir: effectiveAgent.workingDir,
                mode: resolvedWorkspace.mode,
                branch: resolvedWorkspace.branch,
                inherited: resolvedWorkspace.inherited,
              }
            : undefined;
          const invoke = (id?: string, seenMessageId?: string) =>
            executeCli(
              effectiveAgent,
              buildDirectTurnPrompt(
                { ...event, systemPrompt: instructions },
                effectiveAgent.cliId,
                Boolean(id),
                files?.inputs,
                hasPostIpc,
                seenMessageId,
                workspaceHint,
              ),
              id,
              signal,
              progress,
              files,
              {
                workerCommand: options.workerCommand,
                turnWorkerCommand: options.turnWorkerCommand,
                turnEnv,
                onActivity: ctx.activity,
                onDiagnostic: logDiagnostic,
                interaction,
                sessionPool,
                sessionPoolKey,
              },
            );
          const reply = await invoke(session, lastSeenMessageId).catch((err) => {
            if (!session || (!isMissingCliSession(effectiveAgent, err) && !isBusyCliSession(effectiveAgent, err))) throw err;
            sessionPool.evict(sessionPoolKey);
            sessions.set(bindingKey);
            return invoke();
          });
          if (reply.sessionId) {
            sessions.set(bindingKey, reply.sessionId, revision, event.triggerMessage.id);
          }
          if (files) {
            const outputs = await readdir(files.output, { withFileTypes: true });
            if (outputs.length > 16) throw new Error('Too many output artifacts');
            for (const item of outputs) {
              if (item.isFile()) files.artifacts.push({ path: item.name });
            }
          }
          return {
            status: 'completed',
            content: reply.content,
            adapterMeta: {
              adapter: 'bubai-cli-direct',
              cliId: effectiveAgent.cliId,
              ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
            },
          };
        } finally {
          releaseWorkspace?.();
        }
      },
      stop() {
        discoveryAbort.abort();
        sessionPool.closeAll();
      },
    },
    journal,
  );
  const bridge = await bridgePromise;

  scheduleAsyncModelDiscovery(agents);

  return {
    ...bridge,
    async reconfigure(next: DirectCliAgentConfig) {
      await enqueueReconfigure(() => runReconfigure(next));
    },
  };
}
