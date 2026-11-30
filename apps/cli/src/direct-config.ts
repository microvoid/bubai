import { cliExecutable, resolveCliId, supportedCliIds, type PermissionMode } from '@bubx/bot-adapters';
import { validateDirectRuntime } from '@bubx/bot-adapters/direct';
import { resolveDirectPreset, runtimeOverrides } from './direct-preset';
import { findExecutable } from '@bubx/agent/process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import {
  loadCliConfig,
  resolvePiModel,
  saveCliConfig,
  type DirectCliAgentConfig,
} from './config';

type Flags = Record<string, string | boolean>;
export type RuntimeMode = 'botmux' | 'direct' | 'hybrid' | 'pi';

const MACOS_BUNDLED_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

function resolveCliBinary(cliId: Parameters<typeof cliExecutable>[0], explicit?: string): string | undefined {
  if (explicit) {
    const found = findExecutable(explicit);
    if (found) return found;
  }
  const bin = cliExecutable(cliId);
  const onPath = findExecutable(bin);
  if (onPath) return onPath;
  if (process.platform === 'darwin' && bin === 'codex') {
    return findExecutable(MACOS_BUNDLED_CODEX);
  }
  return undefined;
}

export function configuredAgents(selection?: string[]) {
  const agents = loadCliConfig().localAgents ?? [];
  return agents
    .filter((agent) => !selection || selection.includes(agent.externalId))
    .map((agent) => {
      const cliId = resolveCliId(agent.cliId);
      const permissionMode = agent.permissionMode ?? 'workspace-write';
      const executable = cliId && resolveCliBinary(cliId, agent.executable);
      if (!cliId || !executable)
        throw new Error(`Install ${agent.cliId} or remove local agent ${agent.externalId}`);
      if (!['read-only', 'workspace-write', 'full-access'].includes(permissionMode))
        throw new Error(`Invalid permission mode for ${agent.name}`);
      if (!path.isAbsolute(agent.workingDir) || !fs.statSync(agent.workingDir).isDirectory())
        throw new Error(`Invalid working directory for ${agent.name}`);
      validateDirectRuntime(cliId, agent.runtime);
      return { ...agent, cliId, permissionMode, executable };
    });
}

export function configureAgents(flags: Flags, warnings: string[] = []) {
  const config = loadCliConfig();
  const agents = config.localAgents ?? [];
  if (flags.cwd !== undefined && typeof flags.cwd !== 'string') throw new Error('Expected a directory after --cwd');
  const workingDir = fs.realpathSync(path.resolve(String(flags.cwd ?? '.')));
  if (!fs.statSync(workingDir).isDirectory()) throw new Error('Expected a working directory');
  const preset = flags.preset === undefined ? undefined : resolveDirectPreset(flags, warnings);
  const permission = preset?.permissionMode ?? flags.permission;
  if (
    permission !== undefined &&
    !['workspace-write', 'read-only', 'full-access'].includes(String(permission))
  )
    throw new Error('Unknown permission mode');
  const selected: DirectCliAgentConfig[] = [];
  const cliIds = preset ? [preset.cliId] : new Set(String(flags.cli ?? '').split(','));
  for (const item of cliIds) {
    const cliId = resolveCliId(item);
    const executable = cliId && resolveCliBinary(cliId);
    if (!cliId || !executable)
      throw new Error(`Expected an installed CLI (${supportedCliIds.join(', ')}), got "${item}"`);
    const name = preset?.name ?? flags.name;
    const existing = agents.find(
      (a) => a.cliId === cliId && a.workingDir === workingDir && (!name || a.name === name),
    );
    // Presets supply a name even when --name is omitted: a reviewer and a developer
    // can use the same CLI in the same directory without sharing an identity.
    const runtime = preset ? preset.runtime : { ...existing?.runtime, ...runtimeOverrides(flags) };
    validateDirectRuntime(cliId, runtime);
    const profile = preset ? { ...preset.agent } : existing?.agent;
    if (preset && profile) {
      // Keep a clear instruction across an offline add, daemon restart or retry.
      // An omitted field on a fresh local preset is still owned by the server.
      for (const field of ['description', 'systemPrompt'] as const) {
        if (profile[field] === undefined && existing?.agent?.[field] !== undefined) profile[field] = '';
      }
    }
    const agent: DirectCliAgentConfig = {
      externalId: existing?.externalId ?? `direct-${cliId}-${randomUUID()}`,
      cliId,
      executable,
      workingDir,
      name: String(name || existing?.name || `${cliId} (${os.hostname()})`),
      permissionMode: (permission || existing?.permissionMode || 'workspace-write') as PermissionMode,
      ...(runtime && Object.keys(runtime).length && { runtime }),
      ...(profile && Object.keys(profile).length && { agent: profile }),
    };
    if (existing) agents[agents.indexOf(existing)] = agent;
    else agents.push(agent);
    selected.push(agent);
  }
  saveCliConfig({ localAgents: agents });
  return selected;
}

export async function selectRuntime(
  flags: Flags,
  endpoint: string,
  interactive = Boolean(process.stdin.isTTY),
): Promise<{ mode: RuntimeMode; selectedAgents?: string[] }> {
  const mode = flags.mode ?? 'auto';
  if (mode === 'pi') {
    resolvePiModel();
    return { mode };
  }
  if (!['auto', 'direct', 'botmux'].includes(String(mode)))
    throw new Error('Expected --mode auto|direct|botmux|pi');
  if (mode === 'botmux' || (mode === 'auto' && flags.bots)) return { mode: 'botmux' };
  if (flags.cli) {
    return { mode: 'direct', selectedAgents: configureAgents(flags).map((agent) => agent.externalId) };
  }
  const config = loadCliConfig();
  const configured = config.localAgents?.length;
  const hasPi = Boolean(config.piAgents?.length);
  let reachable = false;
  if (mode === 'auto') {
    reachable = await fetch(endpoint.replace(/\/+$/, '') + '/api/bots', {
      signal: AbortSignal.timeout(2000),
    })
      .then(async (res) => {
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel();
          return true;
        }
        if (!res.ok) return false;
        const { bots } = await res.json();
        return Array.isArray(bots) && bots.length > 0;
      })
      .catch(() => false);
    if (
      reachable &&
      (configured || !hasPi || !interactive || !supportedCliIds.some((id) => resolveCliBinary(id)))
    )
      return { mode: configured ? 'hybrid' : 'botmux' };
  }
  if (!configured) {
    const available = supportedCliIds.filter((id) => resolveCliBinary(id));
    if (mode === 'auto' && !interactive && hasPi) {
      resolvePiModel();
      return { mode: 'pi' };
    }
    if (!available.length && mode === 'auto') {
      resolvePiModel();
      return { mode: 'pi' };
    }
    if (!available.length)
      throw new Error(
        `No local runtime available. Start Botmux or install and sign in to a local CLI (${supportedCliIds.join(', ')}).`,
      );
    if (!interactive)
      throw new Error(`Choose a local CLI: bub start --cli ${available.join(',')} --cwd <directory>`);
    const tty = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (mode === 'auto' && hasPi) {
        const answer = await tty.question('Also configure local CLI(s) ' + available.join(', ') + '? [y/N] ');
        if (!/^y(es)?$/i.test(answer.trim())) {
          resolvePiModel();
          return { mode: reachable ? 'botmux' : 'pi' };
        }
      }
      const cli = (await tty.question(`Local CLI(s) [${available.join(',')}]: `)) || available.join(',');
      const cwd = (await tty.question(`Working directory [${process.cwd()}]: `)) || process.cwd();
      const name = await tty.question('Bot name [automatic]: ');
      const permission = await tty.question(
        'Permission: read-only / workspace-write / full-access [workspace-write]: ',
      );
      configureAgents({ cli, cwd, name, permission: permission || 'workspace-write' });
    } finally {
      tty.close();
    }
  }
  return { mode: reachable ? 'hybrid' : 'direct' };
}
