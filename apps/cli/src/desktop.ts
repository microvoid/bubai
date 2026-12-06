import { dirname, isAbsolute } from 'node:path';
import { getConfigPath, loadCliConfig, saveCliConfig, type DirectCliAgentConfig } from './config';
import { configureAgents } from './direct-config';
import { activateOnDaemon, currentCliVersion, daemonEntryForRestart, daemonRequest, restartDaemon, runDaemon, startDaemon, stopDaemonAndWait } from './daemon';
import { desktopBotmuxCommand } from './desktop-botmux';
import { withAgentAddLock } from './agent-add-lock';

type Flags = Record<string, string | boolean>;
export interface DesktopBinding { channel?: string; autoReply: boolean }

function localAgent(agent: DirectCliAgentConfig, binding?: DesktopBinding) {
  return {
    id: agent.externalId, name: agent.name, cli: agent.cliId, cwd: agent.workingDir,
    channel: binding?.channel ?? null, autoReply: binding?.autoReply ?? false,
    permission: agent.permissionMode ?? 'workspace-write',
    model: agent.runtime?.model ?? null,
    reasoningEffort: agent.runtime?.reasoningEffort ?? null,
    serviceTier: agent.runtime?.serviceTier ?? null,
  };
}

function desktopDaemonArgs(config: ReturnType<typeof loadCliConfig>): string[] {
  const args = ['--runtime', 'direct', '--include-desktop-botmux'];
  const selected = (config.localAgents ?? []).map(agent => agent.externalId);
  if (selected.length > 0) {
    args.push('--selected-agents', selected.join(','));
  } else {
    args.push('--selected-agents');
  }
  return args;
}

/** Private JSON protocol. Delegates lifecycle to the standard detached CLI daemon. */
export async function desktopCommand(command: string | undefined, args: string[], flags: Flags) {
  if (!process.env.BUBAI_CONFIG_DIR || !isAbsolute(process.env.BUBAI_CONFIG_DIR))
    throw new Error('Desktop commands require an absolute BUBAI_CONFIG_DIR');
  if (command?.startsWith('botmux-')) return desktopBotmuxCommand(command, args, flags);
  if (command === 'status') return daemonRequest();
  if (command === 'stop') return { stopped: Boolean(await stopDaemonAndWait('main')) };
  if (command === 'start') {
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before starting the desktop bridge');
    const desiredArgs = desktopDaemonArgs(config);
    const running = await daemonRequest();
    if (running && running.version !== currentCliVersion()) {
      if ((running.activeTurns ?? 0) > 0 && running.supportsDrain) {
        await restartDaemon({ execPath: process.execPath, entry: daemonEntryForRestart(), args: desiredArgs });
        return daemonRequest();
      }
      await stopDaemonAndWait('main');
    }
    await startDaemon(async () => desiredArgs, 'main', true);
    return daemonRequest();
  }
  if (command === 'restart') {
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before starting the desktop bridge');
    await stopDaemonAndWait('main');
    await startDaemon(async () => desktopDaemonArgs(config), 'main', true);
    return daemonRequest();
  }
  if (command === 'list') {
    const config = loadCliConfig();
    return (config.localAgents ?? []).map(agent => localAgent(agent, config.desktopBindings?.[agent.externalId]));
  }
  if (command === 'run') {
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before starting the desktop bridge');
    // An empty daemon still serves its socket, ready for the first GUI addition.
    await runDaemon({ stateDir: dirname(getConfigPath()), serverUrl: config.serverUrl, token: config.token, botmuxEndpoint: 'http://127.0.0.1:7891', includeDesktopBotmux: true },
      'direct', 10, (config.localAgents ?? []).map(agent => agent.externalId));
    return undefined;
  }
  if (command === 'add') return withAgentAddLock(async () => {
    if (typeof flags.name !== 'string' || !flags.name.trim()) throw new Error('Agent name is required');
    if (typeof flags.cwd !== 'string' || !isAbsolute(flags.cwd)) throw new Error('Choose an absolute working directory');
    if (typeof flags.cli !== 'string' || flags.cli.includes(',')) throw new Error('Choose one supported CLI');
    if (!(await daemonRequest())?.supportsActivation) throw new Error('Start the desktop bridge before adding an agent');
    const permission =
      typeof flags.permission === 'string' &&
      (flags.permission === 'read-only' ||
        flags.permission === 'workspace-write' ||
        flags.permission === 'full-access')
        ? flags.permission
        : 'workspace-write';
    const [agent] = configureAgents({ ...flags, name: flags.name.trim(), permission });
    if (!agent) throw new Error('No agent was configured');
    const config = loadCliConfig();
    const binding: DesktopBinding = {
      ...(typeof flags.channel === 'string' && flags.channel.trim() ? { channel: flags.channel.trim() } : {}),
      autoReply: flags['auto-reply'] === true,
    };
    const existing = config.desktopBindings?.[agent.externalId];
    if (existing && (existing.channel !== binding.channel || existing.autoReply !== binding.autoReply))
      throw new Error('This agent already exists with a different channel or reply setting. Remove it before changing its binding.');
    saveCliConfig({ desktopBindings: { ...config.desktopBindings, [agent.externalId]: binding } });
    try {
      await activateOnDaemon([agent.externalId]);
    } catch (error) {
      throw new Error('Agent saved, but could not connect. Restart the bridge to retry: ' +
        (error instanceof Error ? error.message : String(error)));
    }
    return localAgent(agent, binding);
  });
  if (command === 'remove') return withAgentAddLock(async () => {
    const config = loadCliConfig();
    const agents = config.localAgents ?? [];
    if (!args[0] || !agents.some(agent => agent.externalId === args[0])) return false;
    const bindings = { ...config.desktopBindings };
    delete bindings[args[0]];
    saveCliConfig({ localAgents: agents.filter(agent => agent.externalId !== args[0]), desktopBindings: bindings });
    // The supervisor restarts its owned daemon after removal to disconnect it.
    return true;
  });
  throw new Error('Unknown desktop command');
}
