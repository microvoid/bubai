import { createBubAgentRunner, resolveProfile } from '@bubx/agent';
import { TurnLimiter } from '@bubx/bot-adapters/process';
import { askRegistry, turnHost } from './pi-host';
import { normalizeServerUrl } from '@bubai/chat-client';
import { randomUUID } from 'node:crypto';
import {
  openTurnJournal,
  startRuntimeBridge,
  STATIC_SERVE_CAPABILITY,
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

export function createPiProvider(
  scope: string,
  agents: PiAgentConfig[],
  config: PiModelConfig,
  timeoutMs?: number,
): LocalRuntimeProvider {
  const runner = createBubAgentRunner(config, { concurrency: 'host' });
  const profiles = new Map(agents.map((agent) => [agent.externalId, resolveProfile(agent)]));
  const asks = askRegistry();
  return {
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
    onAskAnswered: asks.answered,
    prepareTurn(event) {
      const profile = agents.find((a) => a.externalId === (event.externalId || event.botId));
      const duration = (profile && profiles.get(profile.externalId)?.defaultTimeoutMs) ?? timeoutMs;
      return {
        stage: 'pi',
        messageId: event.replyTarget.messageId,
        agentId: event.botId,
        bindingKey: JSON.stringify([
          scope,
          event.botId,
          event.channel.id,
          event.replyTarget.threadId || event.threadId || '',
        ]),
        deadline: duration === undefined ? undefined : Date.now() + duration,
      };
    },
    async executeTurn(ctx) {
      const { event, initial } = ctx;
      if (!event) {
        return {
          status: 'failed',
          content: 'Pi turn interrupted by bridge restart',
        };
      }
      const id = event.externalId || event.botId;
      const agentCfg = agents.find((a) => a.externalId === id);
      const profile = profiles.get(id);
      if (!profile) return { status: 'failed', content: 'Unknown Pi agent' };
      const turnId = event.turnId || event.replyTarget.messageId;
      return runner.run(
        {
          bindingKey: initial.bindingKey,
          content: event.triggerMessage.content,
          history: event.history,
          systemPrompt: event.systemPrompt,
          signal: ctx.signal,
          files: ctx.files,
          profile,
          cwd: agentCfg?.workingDir,
          apiKey: ctx.gatewayToken,
          headers: turnId ? { 'X-Bubai-Turn-Id': turnId } : undefined,
          modelOverride: agentCfg?.modelOverride,
        },
        turnHost(ctx, asks),
      );
    },
    stop: runner.stop,
  };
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
