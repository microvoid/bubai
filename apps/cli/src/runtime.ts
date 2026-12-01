import { fileURLToPath } from 'node:url';
import { TurnLimiter } from '@bubx/agent/process';
import { startBotmuxBridge, type BotmuxBridgeOptions } from '@bubx/bot-adapters/botmux';
import { startDirectBridge } from '@bubx/bot-adapters/direct';
import { loadCliConfig, type DirectCliAgentConfig, type PiAgentConfig } from './config';
import { configuredAgents, type RuntimeMode } from './direct-config';

export async function startRuntime(
  options: BotmuxBridgeOptions & { includePi?: boolean },
  mode: RuntimeMode,
  concurrency?: number,
  selectedAgents?: string[],
) {
  const localOptions = { ...options, limiter: new TurnLimiter(concurrency ?? 3) };
  type Instance = Awaited<ReturnType<typeof startBotmuxBridge>>;
  const instances: Instance[] = [];
  const localAgents = new Map<string, { id: string; kind: 'direct' | 'pi' }>();
  const directBridges = new Map<string, Awaited<ReturnType<typeof startDirectBridge>>>();
  const hasBotmux = mode === 'botmux' || mode === 'hybrid';
  let stopped = false;
  let activation = Promise.resolve();

  function stop() {
    stopped = true;
    for (const instance of instances.splice(0)) instance.stop();
    localAgents.clear();
    directBridges.clear();
  }

  function attach(kind: 'direct' | 'pi', configs: { externalId: string }[], instance: Instance) {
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
    const bundled = !import.meta.url.endsWith('.ts');
    const entry = bundled ? fileURLToPath(import.meta.url) : undefined;
    const workerCommand = entry ? [entry, '_direct-worker'] : undefined;
    const turnWorkerCommand = entry ? [entry, '_direct-turn'] : undefined;
    const instance = await startDirectBridge(
      { ...localOptions, workerCommand, turnWorkerCommand },
      agents,
      concurrency,
      options.turnTimeoutMs,
    );
    attach('direct', agents, instance);
    for (const agent of agents) directBridges.set(agent.externalId, instance);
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

  const localIds = (kind: 'direct' | 'pi') =>
    [...localAgents.values()].filter(agent => agent.kind === kind).map(agent => agent.id);

  try {
    if (mode === 'pi' || options.includePi) await addPi();
    if (hasBotmux) instances.push(await startBotmuxBridge(options));
    if (mode === 'hybrid' || (mode === 'direct' && selectedAgents?.length !== 0)) {
      await addDirect(configuredAgents(selectedAgents));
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
      activateAgents(ids: string[]) {
        const pending = activation.then(() => activate(ids));
        activation = pending.catch(() => {});
        return pending;
      },
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}
