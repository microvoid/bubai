import { createBubAgentRunner, resolveProfile } from '@bubx/agent';
import { TurnLimiter } from '@bubx/bot-adapters/process';
import { turnHost } from './pi-host';
import { normalizeServerUrl } from '@bubai/chat-client';
import { randomUUID } from 'node:crypto';
import {
  buildTurnBindingKey,
  createUnifiedSessionProvider,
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
 * (`@mariozechner/pi-agent-core`) sessions. Shares `createUnifiedSessionProvider`,
 * ask registry, bindingKey, and coalesced follow-up handling with external CLI drivers.
 */
export function createPiSessionDriver(
  scope: string,
  agents: PiAgentConfig[],
  config: PiModelConfig,
  timeoutMs?: number,
): BotSessionDriver {
  const runner = createBubAgentRunner(config, { concurrency: 'host' });
  const profiles = new Map(agents.map((agent) => [agent.externalId, resolveProfile(agent)]));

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
            ? ['progress_steps', 'interactive_ask', STATIC_SERVE_CAPABILITY]
            : ['progress_steps', STATIC_SERVE_CAPABILITY],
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
      return runner.steer(bindingKey, {
        turnId: input.turnId,
        messageId: input.triggerMessage.id,
        senderName: input.triggerMessage.senderName,
        senderRole: input.triggerMessage.senderRole,
        text: input.triggerMessage.content,
        files: input.localInputPaths,
        timestamp: input.triggerMessage.createdAt,
      });
    },
    drainUnconsumedSteers(bindingKey) {
      return runner.drainUnconsumedSteers(bindingKey);
    },
    async cancelTurn(bindingKey, reason) {
      return runner.abort(bindingKey, reason);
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
      return runner.run(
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
    },
    stop: runner.stop,
  };
}

export function createPiProvider(
  scope: string,
  agents: PiAgentConfig[],
  config: PiModelConfig,
  timeoutMs?: number,
): LocalRuntimeProvider {
  return createUnifiedSessionProvider(
    createPiSessionDriver(scope, agents, config, timeoutMs),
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
  const provider = createPiProvider(scope, agents, modelConfig, timeoutMs);
  return startRuntimeBridge(
    { ...options, limiter: options.limiter ?? new TurnLimiter(concurrency) },
    provider,
    openTurnJournal(scope, 'pi', options.stateDir),
  );
}
