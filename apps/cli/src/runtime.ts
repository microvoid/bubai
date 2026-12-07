import { join } from 'node:path';
import { normalizeDesktopBotmuxEndpoint, type DesktopBotmuxAgentConfig } from './desktop-botmux';
import { fileURLToPath } from 'node:url';
import { TurnLimiter } from '@bubx/agent/process';
import { startBotmuxBridge, type BotmuxBridgeOptions } from '@bubx/bot-adapters/runtimes/botmux';
import { startDirectBridge } from '@bubx/bot-adapters/runtimes/cli';
import {
  loadCliConfig,
  persistLocalAgentRuntime,
  type DirectCliAgentConfig,
  type PiAgentConfig,
} from './config';
import { configuredAgents, type RuntimeMode } from './direct-config';

export async function startRuntime(
  options: BotmuxBridgeOptions & { includePi?: boolean; includeDesktopBotmux?: boolean; postSocketPath?: string },
  mode: RuntimeMode,
  concurrency?: number,
  selectedAgents?: string[],
) {
  const localOptions = { ...options, limiter: new TurnLimiter(concurrency ?? 10) };
  type Instance = Awaited<ReturnType<typeof startBotmuxBridge>> & {
    activeTurnCount?: () => number;
    drain?: (timeoutMs?: number) => Promise<{ drained: boolean; remaining: number }>;
    stopAndReportInterrupted?: (reason?: string) => Promise<void>;
    reconnectAll?: () => void;
  };
  const instances: Instance[] = [];
  const localAgents = new Map<string, { id: string; kind: 'direct' | 'pi' | 'botmux' }>();
  const directBridges = new Map<string, Awaited<ReturnType<typeof startDirectBridge>>>();
  const desktopBotmux = options.includeDesktopBotmux ? loadCliConfig().desktopBotmuxAgents ?? [] : [];
  const hasDefaultBotmux = mode === 'botmux' || mode === 'hybrid';
  const hasBotmux = hasDefaultBotmux || desktopBotmux.length > 0;
  let stopped = false;
  let activation = Promise.resolve();

  function stop() {
    stopped = true;
    for (const instance of instances.splice(0)) instance.stop();
    localAgents.clear();
    directBridges.clear();
  }

  function attach(kind: 'direct' | 'pi' | 'botmux', configs: { externalId: string }[], instance: Instance) {
    if (stopped) {
      instance.stop();
      throw new Error('Bridge stopped during agent activation');
    }
    instances.push(instance);
    // startRuntimeBridge returns the provisioned gateway IDs in discovery order.
    configs.forEach((agent, index) => localAgents.set(agent.externalId, { id: instance.agentIds[index], kind }));
  }

  async function addDirect(agents: DirectCliAgentConfig[]) {
    // The single-file CLI re-enters its own binary to supervise the native CLI and load fresh adapter code per turn.
    const compiled = import.meta.url.startsWith('file:///$bunfs/') || import.meta.url.startsWith('/$bunfs/');
    const bundled = !import.meta.url.endsWith('.ts');
    const entry = bundled && !compiled ? fileURLToPath(import.meta.url) : undefined;
    const workerCommand = compiled ? ['_direct-worker'] : entry ? [entry, '_direct-worker'] : undefined;
    const turnWorkerCommand = compiled ? ['_direct-turn'] : entry ? [entry, '_direct-turn'] : undefined;
    const bindings = loadCliConfig().desktopBindings;
    // Desktop agents can choose different channels; each registration must retain its binding.
    const groups = bindings ? agents.map(agent => [agent]) : [agents];
    for (const group of groups) {
      const binding = bindings?.[group[0]?.externalId];
      const instance = await startDirectBridge(
        {
          ...localOptions,
          ...(binding ? { channelRef: binding.channel, autoReply: binding.autoReply } : {}),
          workerCommand,
          turnWorkerCommand,
          postSocketPath: options.postSocketPath,
          onPersistAgentRuntime: (externalId, nextRuntime) =>
            persistLocalAgentRuntime(externalId, nextRuntime),
        },
        group,
        concurrency,
        options.turnTimeoutMs,
      );
      attach('direct', group, instance);
      for (const agent of group) directBridges.set(agent.externalId, instance);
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
    const direct = configuredAgents(ids);
    for (const agent of direct) {
      await directBridges.get(agent.externalId)?.reconfigure(agent);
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

  const localIds = (kind: 'direct' | 'pi' | 'botmux') =>
    [...localAgents.values()].filter(agent => agent.kind === kind).map(agent => agent.id);

  try {
    if (mode === 'pi' || options.includePi) await addPi();
    if (hasDefaultBotmux) instances.push(await startBotmuxBridge(options));
    if (desktopBotmux.length) await addDesktopBotmux(desktopBotmux);
    if (mode === 'hybrid' || (mode === 'direct' && selectedAgents?.length !== 0)) {
      const directAgents = configuredAgents(selectedAgents);
      if (directAgents.length > 0) await addDirect(directAgents);
    }
    return {
      get agentIds() { return instances.flatMap(instance => instance.agentIds); },
      get directIds() { return localIds('direct'); },
      get directExternalIds() { return [...directBridges.keys()]; },
      get piIds() { return localIds('pi'); },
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
      activateAgents(ids: string[]) {
        const pending = activation.then(() => activate(ids));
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
      async drain(timeoutMs = 300_000) {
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
        await Promise.allSettled(
          active.map((inst) =>
            inst.stopAndReportInterrupted
              ? inst.stopAndReportInterrupted(reason)
              : Promise.resolve(inst.stop()),
          ),
        );
      },
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}
