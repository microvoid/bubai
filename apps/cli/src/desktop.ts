import os from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  getConfigPath,
  loadCliConfig,
  saveCliConfig,
  type DirectCliAgentConfig,
  type PiAgentConfig,
} from './config';
import { configureAgents } from './direct-config';
import {
  activateOnDaemon,
  currentCliVersion,
  daemonEntryForRestart,
  daemonRequest,
  restartDaemon,
  runDaemon,
  startDaemon,
  stopDaemonAndWait,
  type Status,
} from './daemon';
import { desktopBotmuxCommand } from './desktop-botmux';
import { withAgentAddLock } from './agent-add-lock';
import { ensureOfficialBot } from './official-bot';
import { compareSemver, isOlderSemver, parseSemver } from './semver';

type Flags = Record<string, string | boolean>;
export interface DesktopBinding { channel?: string; autoReply: boolean }

/**
 * Returns true only when the running daemon has an unknown version or is older than `desiredVersion`
 * (never downgrading a newer user-installed CLI daemon to an older bundled Desktop sidecar).
 */
export function shouldReplaceDaemonVersion(runningVersion: string | undefined, desiredVersion: string): boolean {
  if (runningVersion === desiredVersion) return false;
  if (!runningVersion) return true;
  const parsedRunning = parseSemver(runningVersion);
  const parsedDesired = parseSemver(desiredVersion);
  if (!parsedRunning || !parsedDesired) return runningVersion !== desiredVersion;
  return compareSemver(parsedDesired, parsedRunning) > 0;
}

function localAgent(agent: DirectCliAgentConfig, binding?: DesktopBinding) {
  return {
    id: agent.externalId, name: agent.name, cli: agent.cliId, cwd: agent.workingDir,
    channel: binding?.channel ?? null, autoReply: binding?.autoReply ?? false,
    permission: agent.permissionMode ?? 'workspace-write',
    model: agent.runtime?.model ?? null,
    reasoningEffort: agent.runtime?.reasoningEffort ?? null,
    serviceTier: agent.runtime?.serviceTier ?? null,
    workspaceMode: agent.runtime?.workspaceMode ?? null,
    worktreeBase: agent.runtime?.worktreeBase ?? null,
    responseStyle: agent.runtime?.responseStyle ?? null,
    delegateVisibility: agent.runtime?.delegateVisibility ?? null,
  };
}

function piDesktopAgent(agent: PiAgentConfig, config: ReturnType<typeof loadCliConfig>) {
  const binding = config.desktopBindings?.[agent.externalId];
  const provider =
    config.piModel?.auth === 'bub-login'
      ? 'bubai'
      : (config.piModel?.provider ?? 'byok');
  return {
    id: agent.externalId,
    name: agent.name,
    cli: 'pi',
    cwd: agent.workingDir ?? os.homedir(),
    channel: binding?.channel ?? null,
    autoReply: binding?.autoReply ?? false,
    permission: agent.permissionMode ?? 'workspace-write',
    model: agent.modelOverride ?? config.piModel?.model ?? null,
    reasoningEffort: null,
    serviceTier: null,
    workspaceMode: null,
    worktreeBase: null,
    responseStyle: null,
    delegateVisibility: null,
    kind: 'pi',
    origin: agent.origin ?? 'user',
    provider,
  };
}

export function desktopDaemonArgs(config: ReturnType<typeof loadCliConfig>): string[] {
  const args = ['--runtime', 'direct', '--include-desktop-botmux'];
  if ((config.piAgents?.length ?? 0) > 0) {
    args.push('--include-pi');
  }
  const selected = (config.localAgents ?? []).map(agent => agent.externalId);
  if (selected.length > 0) {
    args.push('--selected-agents', selected.join(','));
  } else {
    args.push('--selected-agents');
  }
  return args;
}

async function waitForHandoverReplacement(previousPid: number, timeoutMs = 15_000): Promise<Status | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await daemonRequest();
    if (next && next.pid !== previousPid && next.state === 'online') {
      return next;
    }
    if (next && next.pid === previousPid && !next.draining && !next.restartScheduled) {
      return null;
    }
    await delay(100);
  }
  return null;
}

/** Private JSON protocol. Delegates lifecycle to the standard detached CLI daemon. */
export async function desktopCommand(command: string | undefined, args: string[], flags: Flags) {
  if (!process.env.BUBAI_CONFIG_DIR || !isAbsolute(process.env.BUBAI_CONFIG_DIR))
    throw new Error('Desktop commands require an absolute BUBAI_CONFIG_DIR');
  if (command?.startsWith('botmux-')) return desktopBotmuxCommand(command, args, flags);
  if (command === 'status') return daemonRequest();
  if (command === 'stop') {
    return { stopped: Boolean(await stopDaemonAndWait({ source: 'desktop-stop', allowDowngrade: true })) };
  }
  if (command === 'ensure-official-bot') {
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before configuring the official bot');
    return ensureOfficialBot({
      serverUrl: config.serverUrl,
      token: config.token,
      source: 'desktop',
      cwd: typeof flags.cwd === 'string' ? flags.cwd : undefined,
      optOutFlag: Boolean(flags['no-default-bot']),
    });
  }
  if (command === 'start') {
    const initialConfig = loadCliConfig();
    if (!initialConfig.serverUrl || !initialConfig.token)
      throw new Error('Sign in before starting the desktop bridge');
    const official = await ensureOfficialBot({
      serverUrl: initialConfig.serverUrl,
      token: initialConfig.token,
      source: 'desktop',
      optOutFlag: Boolean(flags['no-default-bot']),
    }).catch(() => ({ action: 'skipped' as const, reason: 'unreachable' as const }));
    const config = loadCliConfig();
    const desiredArgs = desktopDaemonArgs(config);
    const running = await daemonRequest();
    if (running?.version && isOlderSemver(currentCliVersion(), running.version)) {
      if ((official.action === 'created' || official.action === 'reused') && running.supportsActivation) {
        await activateOnDaemon([official.agent.externalId]).catch(() => {});
        return (await daemonRequest()) ?? running;
      }
      return running;
    }
    if (running && shouldReplaceDaemonVersion(running.version, currentCliVersion())) {
      if (running.supportsDrain) {
        const scheduled = await restartDaemon({
          execPath: process.execPath,
          entry: daemonEntryForRestart(),
          args: desiredArgs,
          version: currentCliVersion(),
        });
        if (scheduled?.downgradeBlocked) {
          return daemonRequest();
        }
        if (scheduled) {
          const replaced = await waitForHandoverReplacement(running.pid);
          if (replaced) return replaced;
          const stillRunning = await daemonRequest();
          if (stillRunning && (stillRunning.state === 'online' || (stillRunning.activeTurns ?? 0) > 0)) {
            return stillRunning;
          }
        }
      } else {
        await stopDaemonAndWait({ source: 'desktop-start', allowDowngrade: false });
      }
    }
    await startDaemon(async () => desiredArgs, true);
    const afterStart = await daemonRequest();
    if (
      afterStart &&
      (official.action === 'created' || official.action === 'reused') &&
      afterStart.supportsActivation
    ) {
      await activateOnDaemon([official.agent.externalId]).catch(() => {});
      return (await daemonRequest()) ?? afterStart;
    }
    return afterStart;
  }
  if (command === 'restart') {
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before starting the desktop bridge');
    const desiredArgs = desktopDaemonArgs(config);
    const running = await daemonRequest();
    const keepNewerDaemon = Boolean(running?.version && isOlderSemver(currentCliVersion(), running.version));
    let handoverAttempted = false;
    if (running?.supportsDrain) {
      handoverAttempted = true;
      const scheduled = await restartDaemon(
        keepNewerDaemon
          ? { args: desiredArgs }
          : {
              execPath: process.execPath,
              entry: daemonEntryForRestart(),
              args: desiredArgs,
              version: currentCliVersion(),
            },
      );
      if (scheduled?.downgradeBlocked) {
        return daemonRequest();
      }
      if (scheduled) {
        const replaced = await waitForHandoverReplacement(running.pid);
        if (replaced) return replaced;
      }
    }
    const stillRunning = await daemonRequest();
    if (keepNewerDaemon && stillRunning) {
      return stillRunning;
    }
    if (stillRunning && (stillRunning.activeTurns ?? 0) > 0) {
      return stillRunning;
    }
    if (handoverAttempted && stillRunning && stillRunning.state === 'online') {
      return stillRunning;
    }
    if (stillRunning) await stopDaemonAndWait({ source: 'desktop-restart', allowDowngrade: false });
    await startDaemon(async () => desiredArgs, true);
    return daemonRequest();
  }
  if (command === 'list') {
    const config = loadCliConfig();
    return [
      ...(config.localAgents ?? []).map(agent => localAgent(agent, config.desktopBindings?.[agent.externalId])),
      ...(config.piAgents ?? []).map(agent => piDesktopAgent(agent, config)),
    ];
  }
  if (command === 'run') {
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before starting the desktop bridge');
    // An empty daemon still serves its socket, ready for the first GUI addition.
    await runDaemon(
      {
        stateDir: dirname(getConfigPath()),
        serverUrl: config.serverUrl,
        token: config.token,
        botmuxEndpoint: 'http://127.0.0.1:7891',
        includeDesktopBotmux: true,
        includePi: (config.piAgents?.length ?? 0) > 0,
      },
      'direct',
      10,
      (config.localAgents ?? []).map(agent => agent.externalId),
    );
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
    const targetId = args[0];
    if (!targetId) return false;
    const config = loadCliConfig();
    const agents = config.localAgents ?? [];
    const piAgents = config.piAgents ?? [];
    const hasLocal = agents.some(agent => agent.externalId === targetId);
    const targetPi = piAgents.find(agent => agent.externalId === targetId);
    if (!hasLocal && !targetPi) return false;
    const bindings = { ...config.desktopBindings };
    delete bindings[targetId];
    saveCliConfig({
      localAgents: agents.filter(agent => agent.externalId !== targetId),
      piAgents: piAgents.filter(agent => agent.externalId !== targetId),
      desktopBindings: bindings,
      ...(targetPi?.origin === 'official-default' ? { officialBotOptOut: true } : {}),
    });
    // The supervisor restarts its owned daemon after removal to disconnect it.
    return true;
  });
  throw new Error('Unknown desktop command');
}
