import { join } from 'node:path';
import {
  BubaiClient,
  type BotDelegateCancelPayload,
  type BotGatewayAgentDescriptor,
  type BotTurnRequestedEvent,
} from '@bubai/chat-client';
import { normalizeDesktopBotmuxEndpoint, type DesktopBotmuxAgentConfig } from './desktop-botmux';
import { fileURLToPath } from 'node:url';
import { TurnLimiter } from '@bubx/bot-adapters/process';
import { startBotmuxBridge, type BotmuxBridgeOptions } from '@bubx/bot-adapters/runtimes/botmux';
import { startDirectBridge, WorkspaceTracker } from '@bubx/bot-adapters/runtimes/cli';
import type { AgentProgressSnapshot } from '@bubx/bot-adapters/progress';
import {
  loadCliConfig,
  persistLocalAgentRuntime,
  type DirectCliAgentConfig,
  type PiAgentConfig,
} from './config';
import {
  loadConfiguredAgents,
  type RuntimeMode,
  type SkippedLocalAgent,
} from './direct-config';
import { trackCliEvent } from './telemetry/reporter';

type RuntimeAdapterKind = 'direct' | 'pi' | 'botmux';
type TelemetryTurnStatus = 'completed' | 'failed' | 'timeout' | 'cancelled';

interface TrackedRuntimeTurn {
  turnId: string;
  adapter: RuntimeAdapterKind;
  cliId?: string;
  startedAt: number;
}

const turnsByGatewayClient = new WeakMap<BubaiClient, Map<string, TrackedRuntimeTurn>>();
let activeRuntimeTelemetryRefs = 0;
let originalConnectBotGateway: BubaiClient['connectBotGateway'] | null = null;
let originalCompleteBotTurn: BubaiClient['completeBotTurn'] | null = null;

function inferRuntimeAdapter(agent: BotGatewayAgentDescriptor): RuntimeAdapterKind {
  const caps = agent.capabilities ?? [];
  if (caps.includes('terminal_attach') || caps.includes('session_control')) {
    return 'botmux';
  }
  if (agent.cliId?.trim().toLowerCase() === 'pi') {
    return 'pi';
  }
  return 'direct';
}

function normalizeTurnOutcome(
  rawStatus: string | undefined,
): { status: TelemetryTurnStatus; ok: boolean; errorCode?: string } {
  if (rawStatus === 'completed') {
    return { status: 'completed', ok: true };
  }
  if (rawStatus === 'timeout') {
    return { status: 'timeout', ok: false, errorCode: 'turn_timeout' };
  }
  if (rawStatus === 'interrupted' || rawStatus === 'cancelled') {
    return { status: 'cancelled', ok: false, errorCode: 'turn_cancelled' };
  }
  return { status: 'failed', ok: false, errorCode: 'turn_failed' };
}

function acquireRuntimeTurnTelemetry(): () => void {
  if (activeRuntimeTelemetryRefs === 0) {
    originalConnectBotGateway = BubaiClient.prototype.connectBotGateway;
    originalCompleteBotTurn = BubaiClient.prototype.completeBotTurn;

    const baseConnect = originalConnectBotGateway;
    const baseComplete = originalCompleteBotTurn;

    BubaiClient.prototype.connectBotGateway = function patchedConnectBotGateway(
      this: BubaiClient,
      params,
    ) {
      let turns = turnsByGatewayClient.get(this);
      if (!turns) {
        turns = new Map<string, TrackedRuntimeTurn>();
        turnsByGatewayClient.set(this, turns);
      }
      const sdkTurns = turns;
      const originalOnTurnRequested = params.onTurnRequested;
      const wrappedParams = originalOnTurnRequested
        ? {
            ...params,
            onTurnRequested: (event: BotTurnRequestedEvent) => {
              const messageId = event.replyTarget?.messageId;
              const matchedAgent = params.agents.find((agent) => agent.id === event.botId);
              if (messageId && matchedAgent && !sdkTurns.has(messageId)) {
                const adapter = inferRuntimeAdapter(matchedAgent);
                const cliId = matchedAgent.cliId?.trim() || undefined;
                const turnId = event.turnId?.trim() || messageId;
                sdkTurns.set(messageId, {
                  turnId,
                  adapter,
                  cliId,
                  startedAt: Date.now(),
                });
                trackCliEvent('agent_turn_started', {
                  turn_id: turnId,
                  adapter,
                  adapter_type: adapter,
                  ...(cliId ? { cli_id: cliId } : {}),
                });
              }
              originalOnTurnRequested(event);
            },
          }
        : params;
      return baseConnect.call(this, wrappedParams);
    };

    BubaiClient.prototype.completeBotTurn = function patchedCompleteBotTurn(
      this: BubaiClient,
      messageId,
      input,
      options,
    ) {
      const sdkTurns = turnsByGatewayClient.get(this);
      const tracked = sdkTurns?.get(messageId);
      if (tracked) {
        sdkTurns!.delete(messageId);
        const outcome = normalizeTurnOutcome(input?.status);
        const meta =
          input?.adapterMeta && typeof input.adapterMeta === 'object'
            ? (input.adapterMeta as Record<string, unknown>)
            : undefined;
        const metaCliId =
          typeof meta?.cliId === 'string' && meta.cliId.trim() ? meta.cliId.trim() : undefined;
        const metaErrorClass =
          typeof meta?.errorClass === 'string' && /^[a-z0-9_]{1,40}$/.test(meta.errorClass)
            ? meta.errorClass
            : undefined;
        const metaErrorCode =
          typeof meta?.errorCode === 'string' && /^[a-z0-9_]{1,64}$/.test(meta.errorCode)
            ? meta.errorCode
            : outcome.errorCode;
        const metaFailurePhase =
          meta?.failurePhase === 'cold_start' || meta?.failurePhase === 'mid_turn'
            ? meta.failurePhase
            : undefined;
        const usedFallback = typeof meta?.failoverFrom === 'string' && meta.failoverFrom.trim().length > 0;
        const cliId = metaCliId ?? tracked.cliId;
        const artifactCount = Array.isArray(input?.attachments) ? input.attachments.length : 0;
        trackCliEvent('agent_turn_finished', {
          turn_id: tracked.turnId,
          adapter: tracked.adapter,
          adapter_type: tracked.adapter,
          ...(cliId ? { cli_id: cliId } : {}),
          status: outcome.status,
          ok: outcome.ok,
          ...(metaErrorCode ? { error_code: metaErrorCode } : {}),
          ...(metaErrorClass ? { error_class: metaErrorClass } : {}),
          ...(metaFailurePhase ? { failure_phase: metaFailurePhase } : {}),
          ...(usedFallback ? { used_fallback: true } : {}),
          duration_ms: Math.max(0, Date.now() - tracked.startedAt),
          artifact_count: artifactCount,
        });
      }
      return baseComplete.call(this, messageId, input, options);
    };
  }
  activeRuntimeTelemetryRefs += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRuntimeTelemetryRefs = Math.max(0, activeRuntimeTelemetryRefs - 1);
    if (activeRuntimeTelemetryRefs === 0) {
      if (originalConnectBotGateway) {
        BubaiClient.prototype.connectBotGateway = originalConnectBotGateway;
        originalConnectBotGateway = null;
      }
      if (originalCompleteBotTurn) {
        BubaiClient.prototype.completeBotTurn = originalCompleteBotTurn;
        originalCompleteBotTurn = null;
      }
    }
  };
}

export async function startRuntime(
  options: BotmuxBridgeOptions & {
    includePi?: boolean;
    includeDesktopBotmux?: boolean;
    postSocketPath?: string;
    workspaceTracker?: WorkspaceTracker;
  },
  mode: RuntimeMode,
  concurrency?: number,
  selectedAgents?: string[],
) {
  const workspaceTracker = options.workspaceTracker ?? new WorkspaceTracker();
  const localOptions = { ...options, limiter: new TurnLimiter(concurrency ?? 10) };
  type Instance = Awaited<ReturnType<typeof startBotmuxBridge>> & {
    activeTurnCount?: () => number;
    drain?: (timeoutMs?: number) => Promise<{ drained: boolean; remaining: number }>;
    stopAndReportInterrupted?: (reason?: string) => Promise<void>;
    reconnectAll?: () => void;
    reportSubProgress?: (
      messageId: string,
      subId: string,
      sourceLabel: string,
      snapshot: AgentProgressSnapshot | undefined,
      outcome?: 'done' | 'failed' | 'cancelled',
      milestoneLabel?: string,
      resultSummary?: string,
    ) => Promise<boolean>;
    reportExplicitProgress?: (messageId: string, text: string) => Promise<boolean>;
    touchTurnActivity?: (messageId: string) => boolean;
  };
  const instances: Instance[] = [];
  const localAgents = new Map<string, { id: string; kind: 'direct' | 'pi' | 'botmux' }>();
  const directBridges = new Map<string, Awaited<ReturnType<typeof startDirectBridge>>>();
  const skippedAgentsMap = new Map<string, SkippedLocalAgent>();
  const desktopBotmux = options.includeDesktopBotmux ? loadCliConfig().desktopBotmuxAgents ?? [] : [];
  const hasDefaultBotmux = mode === 'botmux' || mode === 'hybrid';
  const hasBotmux = hasDefaultBotmux || desktopBotmux.length > 0;
  let stopped = false;
  let activation = Promise.resolve();
  const releaseTurnTelemetry = acquireRuntimeTurnTelemetry();

  function logRuntimeEvent(event: string, extra: Record<string, unknown>) {
    try {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event, pid: process.pid, ...extra }));
    } catch {
      /* ignore logging failures */
    }
  }

  function stop() {
    stopped = true;
    for (const instance of instances.splice(0)) instance.stop();
    localAgents.clear();
    directBridges.clear();
    skippedAgentsMap.clear();
    releaseTurnTelemetry();
  }

  function attach(kind: 'direct' | 'pi' | 'botmux', configs: { externalId: string }[], instance: Instance) {
    if (stopped) {
      instance.stop();
      throw new Error('Bridge stopped during agent activation');
    }
    instances.push(instance);
    // startRuntimeBridge returns the provisioned gateway IDs in discovery order.
    configs.forEach((agent, index) => {
      localAgents.set(agent.externalId, { id: instance.agentIds[index], kind });
      skippedAgentsMap.delete(agent.externalId);
    });
  }

  async function addDirect(agents: DirectCliAgentConfig[], opts?: { isolateGroupFailures?: boolean }) {
    // The single-file CLI re-enters its own binary to supervise the native CLI and load fresh adapter code per turn.
    const compiled = import.meta.url.startsWith('file:///$bunfs/') || import.meta.url.startsWith('/$bunfs/');
    const bundled = !import.meta.url.endsWith('.ts');
    const entry = bundled && !compiled ? fileURLToPath(import.meta.url) : undefined;
    const workerCommand = compiled ? ['_direct-worker'] : entry ? [entry, '_direct-worker'] : undefined;
    const turnWorkerCommand = compiled ? ['_direct-turn'] : entry ? [entry, '_direct-turn'] : undefined;
    const bindings = loadCliConfig().desktopBindings;
    const defaultChannel = localOptions.channelRef?.trim() || undefined;
    const defaultAutoReply = Boolean(localOptions.autoReply ?? false);
    const defaultGroupKey = `${defaultChannel ?? ''}\0${String(defaultAutoReply)}`;
    // Group Direct agents by effective (channel, autoReply) binding so agents without a custom
    // channel/autoReply (or sharing the same channel + autoReply) share ONE Direct bridge & WS.
    const grouped = new Map<
      string,
      {
        channel?: string;
        autoReply: boolean;
        explicitBinding: boolean;
        agents: DirectCliAgentConfig[];
      }
    >();
    for (const agent of agents) {
      const binding = bindings?.[agent.externalId];
      const channel = binding ? (binding.channel?.trim() || undefined) : defaultChannel;
      const autoReply = binding ? Boolean(binding.autoReply ?? false) : defaultAutoReply;
      const groupKey = `${channel ?? ''}\0${String(autoReply)}`;
      const existing = grouped.get(groupKey);
      if (existing) {
        existing.agents.push(agent);
        if (binding) existing.explicitBinding = true;
      } else {
        grouped.set(groupKey, {
          channel,
          autoReply,
          explicitBinding: Boolean(binding),
          agents: [agent],
        });
      }
    }
    const allowGroupIsolation = Boolean(opts?.isolateGroupFailures) && (grouped.size > 1 || instances.length > 0);
    for (const [groupKey, group] of grouped) {
      const journalBackendId = groupKey === defaultGroupKey ? 'direct' : `direct:${groupKey}`;
      try {
        const instance = await startDirectBridge(
          {
            ...localOptions,
            ...(group.explicitBinding || group.channel !== undefined || localOptions.autoReply !== undefined
              ? { channelRef: group.channel, autoReply: group.autoReply }
              : {}),
            journalBackendId,
            workerCommand,
            turnWorkerCommand,
            postSocketPath: options.postSocketPath,
            workspaceTracker,
            onBridgeEvent: (event, fields) => trackCliEvent(event, fields),
            onPersistAgentRuntime: (externalId, nextRuntime) =>
              persistLocalAgentRuntime(externalId, nextRuntime),
          },
          group.agents,
          concurrency,
          options.turnTimeoutMs,
        );
        attach('direct', group.agents, instance);
        for (const agent of group.agents) directBridges.set(agent.externalId, instance);
      } catch (err) {
        if (!allowGroupIsolation || stopped) throw err;
        const message = err instanceof Error ? err.message : String(err);
        for (const agent of group.agents) {
          const skipped: SkippedLocalAgent = {
            externalId: agent.externalId,
            name: agent.name,
            cliId: agent.cliId,
            error: message,
          };
          skippedAgentsMap.set(agent.externalId, skipped);
          logRuntimeEvent('bridge.agent_skipped', { ...skipped });
        }
      }
    }
  }

  async function addDesktopBotmux(agents: DesktopBotmuxAgentConfig[]) {
    for (const agent of agents) {
      const endpoint = normalizeDesktopBotmuxEndpoint(agent.endpoint);
      const instance = await startBotmuxBridge({
        ...options,
        botmuxEndpoint: endpoint,
        botIds: [agent.botId],
        channelRef: agent.channel,
        autoReply: agent.autoReply,
        ...(options.stateDir ? { stateDir: join(options.stateDir, 'botmux', agent.id) } : {}),
      });
      attach('botmux', [{ externalId: agent.id }], instance);
    }
  }

  async function addPi(configs?: PiAgentConfig[]) {
    const { piAgents, startPiBridge } = await import('./bridge-pi');
    const agents = configs ?? piAgents();
    attach('pi', agents, await startPiBridge(localOptions, concurrency, options.turnTimeoutMs, agents));
  }

  async function activate(ids: string[]) {
    if (stopped) throw new Error('Bridge stopped during agent activation');
    const missing = [...new Set(ids)].filter(id => !localAgents.has(id));
    const loaded = loadConfiguredAgents(ids);
    for (const warning of loaded.warnings) {
      logRuntimeEvent('bridge.runtime_unknown_keys_ignored', { ...warning });
    }
    if (loaded.skipped.length > 0) {
      throw new Error(loaded.skipped[0]!.error);
    }
    const direct = loaded.agents;
    for (const agent of direct) {
      await directBridges.get(agent.externalId)?.reconfigure(agent);
      skippedAgentsMap.delete(agent.externalId);
    }
    if (!missing.length) return;
    const additions = direct.filter(agent => missing.includes(agent.externalId));
    const pi = (loadCliConfig().piAgents ?? []).filter(agent => missing.includes(agent.externalId));
    const known = new Set([...direct, ...pi].map(agent => agent.externalId));
    const unknown = missing.filter(id => !known.has(id));
    if (unknown.length) throw new Error('Unknown local agent: ' + unknown.join(', '));
    if (additions.length) await addDirect(additions);
    if (pi.length) {
      if (stopped) throw new Error('Bridge stopped during agent activation');
      await addPi(pi);
    }
  }

  async function reloadHosted(ids: string[]) {
    if (stopped) return;
    const loaded = loadConfiguredAgents(ids);
    for (const warning of loaded.warnings) {
      logRuntimeEvent('bridge.runtime_unknown_keys_ignored', { ...warning });
    }
    for (const skipped of loaded.skipped) {
      skippedAgentsMap.set(skipped.externalId, skipped);
      logRuntimeEvent('bridge.agent_skipped', { ...skipped, during: 'config_reload' });
    }
    for (const agent of loaded.agents) {
      await directBridges.get(agent.externalId)?.reconfigure(agent);
      skippedAgentsMap.delete(agent.externalId);
    }
  }

  const localIds = (kind: 'direct' | 'pi' | 'botmux') =>
    [...localAgents.values()].filter(agent => agent.kind === kind).map(agent => agent.id);

  try {
    if (mode === 'pi' || options.includePi) await addPi();
    if (hasDefaultBotmux) instances.push(await startBotmuxBridge(options));
    if (desktopBotmux.length) await addDesktopBotmux(desktopBotmux);
    if (mode === 'hybrid' || (mode === 'direct' && selectedAgents?.length !== 0)) {
      const loaded = loadConfiguredAgents(selectedAgents);
      for (const warning of loaded.warnings) {
        logRuntimeEvent('bridge.runtime_unknown_keys_ignored', { ...warning });
      }
      for (const skipped of loaded.skipped) {
        skippedAgentsMap.set(skipped.externalId, skipped);
        logRuntimeEvent('bridge.agent_skipped', { ...skipped });
      }
      if (loaded.agents.length > 0) {
        await addDirect(loaded.agents, { isolateGroupFailures: true });
      }
    }
    if (instances.length === 0 && skippedAgentsMap.size > 0) {
      throw new Error([...skippedAgentsMap.values()][0]!.error);
    }
    return {
      get agentIds() { return instances.flatMap(instance => instance.agentIds); },
      get directIds() { return localIds('direct'); },
      get directExternalIds() { return [...directBridges.keys()]; },
      get piIds() { return localIds('pi'); },
      get skippedAgents(): SkippedLocalAgent[] { return [...skippedAgentsMap.values()]; },
      get mode(): RuntimeMode {
        if (localIds('direct').length) return hasBotmux ? 'hybrid' : 'direct';
        if (hasBotmux) return 'botmux';
        return localIds('pi').length ? 'pi' : mode;
      },
      agentIdFor(externalId: string) { return localAgents.get(externalId)?.id; },
      sdkFor(botId: string) {
        for (const instance of directBridges.values()) {
          const sdk = instance.sdkFor?.(botId);
          if (sdk) return sdk;
        }
        return undefined;
      },
      sendDelegateCancel(botId: string, payload: BotDelegateCancelPayload): boolean {
        for (const instance of directBridges.values()) {
          if (instance.sendDelegateCancel?.(botId, payload)) return true;
        }
        return false;
      },
      activeTurnSessionId(turnId: string): string | undefined {
        for (const instance of directBridges.values()) {
          const sessionId = instance.activeTurnSessionId?.(turnId);
          if (sessionId) return sessionId;
        }
        return undefined;
      },
      async reportSubProgress(
        messageId: string,
        subId: string,
        sourceLabel: string,
        snapshot: AgentProgressSnapshot | undefined,
        outcome?: 'done' | 'failed' | 'cancelled',
        milestoneLabel?: string,
        resultSummary?: string,
      ): Promise<boolean> {
        for (const inst of instances) {
          if (
            await inst.reportSubProgress?.(
              messageId,
              subId,
              sourceLabel,
              snapshot,
              outcome,
              milestoneLabel,
              resultSummary,
            )
          ) {
            return true;
          }
        }
        return false;
      },
      async reportExplicitProgress(messageId: string, text: string): Promise<boolean> {
        for (const inst of instances) {
          if (await inst.reportExplicitProgress?.(messageId, text)) {
            return true;
          }
        }
        return false;
      },
      touchTurnActivity(messageId: string): boolean {
        for (const inst of instances) {
          if (inst.touchTurnActivity?.(messageId)) {
            return true;
          }
        }
        return false;
      },
      activateAgents(ids: string[]) {
        const pending = activation.then(() => activate(ids));
        activation = pending.catch(() => {});
        return pending;
      },
      reloadHostedAgents(ids: string[]) {
        const pending = activation.then(() => reloadHosted(ids));
        activation = pending.catch(() => {});
        return pending;
      },
      activeTurnCount() {
        return instances.reduce((sum, inst) => sum + (inst.activeTurnCount?.() ?? 0), 0);
      },
      reconnectAll() {
        if (stopped) return;
        for (const inst of instances) inst.reconnectAll?.();
      },
      async drain(timeoutMs?: number) {
        const results = await Promise.all(
          instances.map((inst) => (inst.drain ? inst.drain(timeoutMs) : Promise.resolve({ drained: true, remaining: 0 }))),
        );
        const remaining = results.reduce((sum, r) => sum + r.remaining, 0);
        return { drained: remaining === 0, remaining };
      },
      async stopAndReportInterrupted(reason?: string) {
        stopped = true;
        const active = instances.splice(0);
        localAgents.clear();
        directBridges.clear();
        try {
          await Promise.allSettled(
            active.map((inst) =>
              inst.stopAndReportInterrupted
                ? inst.stopAndReportInterrupted(reason)
                : Promise.resolve(inst.stop()),
            ),
          );
        } finally {
          releaseTurnTelemetry();
        }
      },
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}
