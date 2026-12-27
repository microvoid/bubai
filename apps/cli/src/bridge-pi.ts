import { createBubAgentRunner, piSessionIdForBindingKey, resolveProfile } from '@bubx/agent';
import { TurnLimiter } from '@bubx/bot-adapters/process';
import { exportNativeThread, THREAD_EXPORT_CAPABILITY } from '@bubx/bot-adapters/runtimes/cli';
import { turnHost } from './pi-host';
import { normalizeServerUrl } from '@bubai/chat-client';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  buildTurnBindingKey,
  createUnifiedSessionProvider,
  formatLiveSteerPromptWithMeta,
  openTurnJournal,
  READ_ONLY_SIDECAR_SYSTEM_ADDENDUM,
  startRuntimeBridge,
  STATIC_SERVE_CAPABILITY,
  type BotSessionDriver,
  type GatewayOptions,
  type LocalRuntimeProvider,
} from '@bubx/bot-adapters/transports/gateway';
import {
  loadCliConfig,
  resolvePiModel,
  saveCliConfig,
  type PiAgentConfig,
  type PiModelConfig,
} from './config';

export function piAgents() {
  const saved = loadCliConfig().piAgents;
  if (saved?.length) return saved;
  const agents: PiAgentConfig[] = [
    {
      profile: 'default',
      name: 'BubAI 助手',
      externalId: 'pi-' + randomUUID(),
      permissionMode: 'workspace-write',
    },
  ];
  saveCliConfig({ piAgents: agents });
  return agents;
}

/**
 * Thin PiBot `BotSessionDriver` backed by persistent `@bubx/agent`
 * (`@mariozechner/pi-agent-core`) sessions with Append-Only JSONL session trees.
 * Shares `createUnifiedSessionProvider`, ask registry, bindingKey, thread export,
 * and coalesced follow-up handling with external CLI drivers.
 */
export function createPiSessionDriver(
  scope: string,
  agents: PiAgentConfig[],
  config: PiModelConfig,
  timeoutMs?: number,
  stateDir?: string,
): BotSessionDriver {
  const piSessionsDir = stateDir ? path.join(stateDir, 'pi-sessions') : undefined;
  const runner = createBubAgentRunner(config, {
    concurrency: 'host',
    ...(piSessionsDir ? { sessionDir: piSessionsDir } : {}),
  });
  const profiles = new Map(agents.map((agent) => [agent.externalId, resolveProfile(agent)]));
  const activeSteerContextByBinding = new Map<
    string,
    { hostTriggerMessageId: string; seenIds: Set<string> }
  >();

  return {
    interruptedMessage: 'Pi turn interrupted by bridge restart',
    async discoverAgents() {
      return agents.map((a) => {
        const profile = profiles.get(a.externalId);
        const isOfficial = a.origin === 'official-default';
        const hasInteractiveTools = Boolean(
          isOfficial || profile?.enableLocalTools || profile?.allowedBins.length,
        );
        return {
          id: a.externalId,
          externalId: a.externalId,
          name: a.name,
          cliId: 'pi',
          ...(a.workingDir ? { workingDir: a.workingDir } : {}),
          ...(isOfficial ? { omitExplicitAgentId: true } : {}),
          capabilities: hasInteractiveTools
            ? ['progress_steps', 'interactive_ask', STATIC_SERVE_CAPABILITY, THREAD_EXPORT_CAPABILITY]
            : ['progress_steps', STATIC_SERVE_CAPABILITY, THREAD_EXPORT_CAPABILITY],
        };
      });
    },
    supportsLiveSteer() {
      return true;
    },
    supportsReadOnlySidecar() {
      return true;
    },
    async steerTurn(bindingKey, input) {
      const steerCtx = activeSteerContextByBinding.get(bindingKey);
      const formatted = formatLiveSteerPromptWithMeta(input, {
        ...(steerCtx
          ? {
              hostTriggerMessageId: steerCtx.hostTriggerMessageId,
              seenMessageIds: steerCtx.seenIds,
            }
          : {}),
        canProactivePost: false,
      });
      const res = runner.steer(bindingKey, {
        turnId: input.turnId,
        messageId: input.triggerMessage.id,
        senderName: input.triggerMessage.senderName,
        senderRole: input.triggerMessage.senderRole,
        text: input.triggerMessage.content,
        formattedText: formatted.text,
        files: input.localInputPaths,
        timestamp: input.triggerMessage.createdAt,
      });
      if (res.accepted && steerCtx) {
        if (input.triggerMessage.id) steerCtx.seenIds.add(input.triggerMessage.id);
        for (const mid of formatted.interveningMessageIds) steerCtx.seenIds.add(mid);
      }
      return res;
    },
    drainUnconsumedSteers(bindingKey) {
      return runner.drainUnconsumedSteers(bindingKey);
    },
    async cancelTurn(bindingKey, reason) {
      return runner.abort(bindingKey, reason);
    },
    async onThreadExport(_externalId, request) {
      const fallbackSessionId =
        !request.sessionId && request.channelId
          ? piSessionIdForBindingKey(
              JSON.stringify([scope, request.agentId, request.channelId, request.threadId || '']),
            )
          : undefined;
      return await exportNativeThread({
        agent: { cliId: 'pi' },
        request: {
          ...request,
          cliId: 'pi',
          ...(request.sessionId ? {} : fallbackSessionId ? { sessionId: fallbackSessionId } : {}),
        },
        stateDir,
        scope,
        deps: {
          ...(piSessionsDir ? { piSessionsDir } : {}),
        },
      });
    },
    prepareTurn(event) {
      const profile = agents.find((a) => a.externalId === (event.externalId || event.botId));
      const duration = (profile && profiles.get(profile.externalId)?.defaultTimeoutMs) ?? timeoutMs;
      return {
        stage: 'pi',
        messageId: event.replyTarget.messageId,
        agentId: event.botId,
        bindingKey: buildTurnBindingKey(scope, event),
        deadline: duration === undefined ? undefined : Date.now() + duration,
      };
    },
    async executeTurn(ctx, helpers) {
      const { event, initial } = ctx;
      const id = event.externalId || event.botId;
      const agentCfg = agents.find((a) => a.externalId === id);
      const profile = profiles.get(id);
      if (!profile) return { status: 'failed', content: 'Unknown Pi agent' };
      const turnId = event.turnId || event.replyTarget.messageId;
      const isReadOnlySidecar = Boolean(ctx.readOnlySidecar);
      const effectiveProfile = isReadOnlySidecar
        ? { ...profile, permissionMode: 'read-only' as const, allowedBins: [] }
        : profile;
      const effectiveSystemPrompt = isReadOnlySidecar
        ? [event.systemPrompt, READ_ONLY_SIDECAR_SYSTEM_ADDENDUM].filter(Boolean).join('\n\n')
        : event.systemPrompt;
      const filteredHistory = helpers.filterHistory(event.history);
      const content = helpers.formatCoalescedPrompt() ?? event.triggerMessage.content;
      const steerCtx = !isReadOnlySidecar
        ? {
            hostTriggerMessageId: event.triggerMessage.id,
            seenIds: new Set<string>(
              [
                ...filteredHistory.map((h) => h.id),
                event.triggerMessage.id,
                ...(ctx.coalescedItems?.map((item) => item.triggerMessage.id) ?? []),
              ].filter((mid): mid is string => Boolean(mid)),
            ),
          }
        : undefined;
      if (steerCtx) {
        activeSteerContextByBinding.set(initial.bindingKey, steerCtx);
      }
      try {
        const res = await runner.run(
          {
            bindingKey: initial.bindingKey,
            content,
            history: filteredHistory,
            systemPrompt: effectiveSystemPrompt,
            signal: ctx.signal,
            files: ctx.files,
            profile: effectiveProfile,
            cwd: agentCfg?.workingDir,
            apiKey: ctx.gatewayToken,
            headers: turnId ? { 'X-Bubai-Turn-Id': turnId } : undefined,
            modelOverride: agentCfg?.modelOverride,
            ...(isReadOnlySidecar
              ? {
                  ephemeral: true,
                  ...(ctx.sidecarParentBindingKey
                    ? { sidecarParentBindingKey: ctx.sidecarParentBindingKey }
                    : {}),
                }
              : {}),
          },
          turnHost(ctx, isReadOnlySidecar ? undefined : helpers.interaction),
        );
        const sessionId = !isReadOnlySidecar ? runner.getSessionId(initial.bindingKey) : undefined;
        return {
          ...res,
          ...(sessionId ? { adapterMeta: { cliId: 'pi', sessionId } } : {}),
        };
      } finally {
        if (steerCtx && activeSteerContextByBinding.get(initial.bindingKey) === steerCtx) {
          activeSteerContextByBinding.delete(initial.bindingKey);
        }
      }
    },
    stop: runner.stop,
  };
}

export function createPiProvider(
  scope: string,
  agents: PiAgentConfig[],
  config: PiModelConfig,
  timeoutMs?: number,
  stateDir?: string,
): LocalRuntimeProvider {
  return createUnifiedSessionProvider(
    createPiSessionDriver(scope, agents, config, timeoutMs, stateDir),
  );
}

export function startPiBridge(
  options: GatewayOptions,
  concurrency = 10,
  timeoutMs?: number,
  agents = piAgents(),
) {
  const scope = normalizeServerUrl(options.serverUrl);
  const cliConfig = loadCliConfig();
  const modelConfig = resolvePiModel({
    ...cliConfig,
    serverUrl: options.serverUrl || cliConfig.serverUrl,
    token: options.botToken || options.token || cliConfig.token,
  });
  const provider = createPiProvider(scope, agents, modelConfig, timeoutMs, options.stateDir);
  return startRuntimeBridge(
    { ...options, limiter: options.limiter ?? new TurnLimiter(concurrency) },
    provider,
    openTurnJournal(scope, 'pi', options.stateDir),
  );
}
