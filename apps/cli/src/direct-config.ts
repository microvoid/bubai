import {
  cliExecutable,
  resolveCliId,
  sanitizeDirectRuntimeForLoad,
  supportedCliIds,
  validateDirectRuntime,
  type CliId,
  type PermissionMode,
  type ToolHydrationSpec,
  type TurnMode,
} from '@bubx/bot-adapters/runtimes/cli';
import { media } from '@bubx/agent/profiles';
import { resolveDirectPreset, runtimeOverrides } from './direct-preset';
import { findExecutable, physicalPath } from '@bubx/bot-adapters/process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import {
  getConfigPath,
  loadCliConfig,
  resolvePiModel,
  saveCliConfig,
  type DirectCliAgentConfig,
} from './config';

type Flags = Record<string, string | boolean>;
export type RuntimeMode = 'botmux' | 'direct' | 'hybrid' | 'pi';

const MACOS_BUNDLED_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export interface SupportedCliMeta {
  id: CliId;
  displayName: string;
  executable: string;
  defaultBotName: string;
  /** Excluded from default auto-scan when another CLI shares the same binary (codex -> codex-app). */
  autoScanHidden?: boolean;
}

/**
 * Authoritative metadata for all supported Direct Agent CLIs, kept in sync with
 * `apps/desktop/src-tauri/src/commands/bridge.rs` (SUPPORTED_CLIS) and
 * `apps/web/src/features/desktop/cli-runtime-options.ts` (defaultBotNameForCli).
 */
export const SUPPORTED_CLI_METADATA: readonly SupportedCliMeta[] = [
  { id: 'claude', displayName: 'Claude Code', executable: 'claude', defaultBotName: 'Local Claude' },
  { id: 'codex-app', displayName: 'Codex App', executable: 'codex', defaultBotName: 'Local Codex' },
  { id: 'codex', displayName: 'Codex CLI', executable: 'codex', defaultBotName: 'Local Codex', autoScanHidden: true },
  { id: 'grok', displayName: 'Grok CLI', executable: 'grok', defaultBotName: 'Local Grok' },
  { id: 'antigravity', displayName: 'Antigravity', executable: 'agy', defaultBotName: 'Local AGY' },
  { id: 'opencode', displayName: 'OpenCode', executable: 'opencode', defaultBotName: 'Local OpenCode' },
  { id: 'opencode2', displayName: 'OpenCode 2', executable: 'opencode2', defaultBotName: 'Local OpenCode 2' },
  { id: 'mimocode', displayName: 'MiMo Code', executable: 'mimo', defaultBotName: 'Local MiMo' },
  { id: 'cursor', displayName: 'Cursor Agent', executable: 'cursor-agent', defaultBotName: 'Local Cursor' },
  { id: 'kimi', displayName: 'Kimi CLI', executable: 'kimi', defaultBotName: 'Local Kimi' },
  { id: 'copilot', displayName: 'GitHub Copilot', executable: 'copilot', defaultBotName: 'Local Copilot' },
  { id: 'pi', displayName: 'Pi Coding Agent', executable: 'pi', defaultBotName: 'Local Pi' },
  { id: 'oh-my-pi', displayName: 'Oh My Pi', executable: 'omp', defaultBotName: 'Local Oh My Pi' },
  { id: 'kiro-cli', displayName: 'Kiro CLI', executable: 'kiro-cli', defaultBotName: 'Local Kiro' },
  { id: 'hermes', displayName: 'Hermes Agent', executable: 'hermes', defaultBotName: 'Local Hermes' },
  { id: 'minimax', displayName: 'MiniMax Code', executable: 'mcode', defaultBotName: 'Local MiniMax' },
  { id: 'dsh', displayName: 'DSH CLI', executable: 'dsh', defaultBotName: 'Local DSH' },
] as const;

const CLI_METADATA_BY_ID: ReadonlyMap<CliId, SupportedCliMeta> = new Map(
  SUPPORTED_CLI_METADATA.map((item) => [item.id, item]),
);

export function getCliMetadata(cliId: CliId): SupportedCliMeta | undefined {
  return CLI_METADATA_BY_ID.get(cliId);
}

export function defaultBotNameForCli(cliId: CliId): string {
  return CLI_METADATA_BY_ID.get(cliId)?.defaultBotName ?? `Local ${cliId}`;
}

export function resolveCliBinary(cliId: Parameters<typeof cliExecutable>[0], explicit?: string): string | undefined {
  if (explicit) {
    const found = findExecutable(explicit);
    if (found) return found;
  }
  const bin = cliExecutable(cliId);
  const onPath = findExecutable(bin);
  if (onPath) return onPath;
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  if (
    process.platform === 'darwin' &&
    bin === 'codex' &&
    (pathDirs.includes('/usr/bin') || pathDirs.includes('/bin'))
  ) {
    return findExecutable(MACOS_BUNDLED_CODEX);
  }
  return undefined;
}

function parseTurnMode(raw: string | boolean | undefined): TurnMode | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'serial' && raw !== 'parallel') {
    throw new Error('Expected --turn-mode serial|parallel');
  }
  return raw;
}

function parseConcurrency(raw: string | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Expected --concurrency <positive integer>');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('Expected --concurrency <positive integer>');
  }
  return value;
}

export interface SkippedLocalAgent {
  externalId: string;
  name: string;
  cliId: string;
  error: string;
}

export interface RuntimeUnknownKeysWarning {
  externalId: string;
  name: string;
  ignoredKeys: string[];
}

export type ResolvedDirectCliAgentConfig = DirectCliAgentConfig & {
  cliId: CliId;
  permissionMode: PermissionMode;
  turnMode: TurnMode;
  executable: string;
};

export interface LoadedConfiguredAgents {
  agents: ResolvedDirectCliAgentConfig[];
  skipped: SkippedLocalAgent[];
  warnings: RuntimeUnknownKeysWarning[];
}

function resolveConfiguredAgent(agent: DirectCliAgentConfig): {
  agent: ResolvedDirectCliAgentConfig;
  ignoredKeys: string[];
} {
  const cliId = resolveCliId(agent.cliId);
  const permissionMode = agent.permissionMode ?? 'workspace-write';
  const turnMode = agent.turnMode ?? 'parallel';
  const executable = cliId && resolveCliBinary(cliId, agent.executable);
  if (!cliId || !executable)
    throw new Error(`Install ${agent.cliId} or remove local agent ${agent.externalId}`);
  if (!['read-only', 'workspace-write', 'full-access'].includes(permissionMode))
    throw new Error(`Invalid permission mode for ${agent.name}`);
  if (turnMode !== 'serial' && turnMode !== 'parallel')
    throw new Error(`Invalid turn mode for ${agent.name}`);
  if (agent.concurrency !== undefined && (!Number.isSafeInteger(agent.concurrency) || agent.concurrency < 1))
    throw new Error(`Invalid concurrency for ${agent.name}`);
  if (!path.isAbsolute(agent.workingDir) || !fs.existsSync(agent.workingDir) || !fs.statSync(agent.workingDir).isDirectory())
    throw new Error(`Invalid working directory for ${agent.name}`);
  const { runtime: sanitizedRuntime, ignoredKeys } = sanitizeDirectRuntimeForLoad(cliId, agent.runtime);
  let resolvedRuntime = sanitizedRuntime;
  if (sanitizedRuntime?.fallbackRuntime) {
    const fb = sanitizedRuntime.fallbackRuntime;
    const fbCliId = resolveCliId(fb.cliId) ?? fb.cliId;
    const fbExecutable = resolveCliBinary(fbCliId, fb.executable);
    resolvedRuntime = {
      ...sanitizedRuntime,
      fallbackRuntime: {
        ...fb,
        cliId: fbCliId,
        ...(fbExecutable ? { executable: fbExecutable } : {}),
      },
    };
  }
  if (agent.hydration) {
    const toolBin = findExecutable(agent.hydration.bin);
    if (!toolBin) throw new Error(`Missing hydrated tool executable "${agent.hydration.bin}" for ${agent.name}`);
  }
  const nextAgent: ResolvedDirectCliAgentConfig = {
    ...agent,
    cliId,
    permissionMode,
    turnMode,
    executable,
  };
  if (resolvedRuntime) {
    nextAgent.runtime = resolvedRuntime;
  } else {
    delete nextAgent.runtime;
  }
  return {
    agent: nextAgent,
    ignoredKeys,
  };
}

export function loadConfiguredAgents(selection?: string[]): LoadedConfiguredAgents {
  const rawAgents = (loadCliConfig().localAgents ?? []).filter(
    (agent) => !selection || selection.includes(agent.externalId),
  );
  const agents: ResolvedDirectCliAgentConfig[] = [];
  const skipped: SkippedLocalAgent[] = [];
  const warnings: RuntimeUnknownKeysWarning[] = [];
  for (const raw of rawAgents) {
    try {
      const { agent, ignoredKeys } = resolveConfiguredAgent(raw);
      if (ignoredKeys.length > 0) {
        warnings.push({
          externalId: raw.externalId,
          name: raw.name,
          ignoredKeys,
        });
      }
      agents.push(agent);
    } catch (err) {
      skipped.push({
        externalId: raw.externalId,
        name: raw.name,
        cliId: raw.cliId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { agents, skipped, warnings };
}

export function configuredAgents(selection?: string[]): ResolvedDirectCliAgentConfig[] {
  const { agents, skipped } = loadConfiguredAgents(selection);
  if (skipped.length > 0) {
    throw new Error(skipped[0]!.error);
  }
  return agents;
}

const DEFAULT_PROFILE_SKILLS: Record<string, string[]> = {
  dreamina: [path.join(os.homedir(), '.agents', 'skills', 'dreamina-canvas-cli', 'SKILL.md')],
  libtv: [
    path.join(os.homedir(), '.agents', 'skills', 'libtv-cli', 'SKILL.md'),
    path.join(os.homedir(), '.agents', 'skills', 'libtv', 'SKILL.md'),
  ],
};

function resolveSkillPaths(rawSkill: string | boolean | undefined, profile?: string): string[] {
  if (typeof rawSkill === 'string' && rawSkill.trim()) {
    return rawSkill
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => {
        const resolved = fs.realpathSync(path.resolve(item));
        return fs.statSync(resolved).isDirectory() ? path.join(resolved, 'SKILL.md') : resolved;
      });
  }
  if (profile && DEFAULT_PROFILE_SKILLS[profile]) {
    for (const candidate of DEFAULT_PROFILE_SKILLS[profile]!) {
      if (fs.existsSync(candidate)) return [fs.realpathSync(candidate)];
    }
  }
  return [];
}

function defaultHydratedWorkspace(slug: string): string {
  const safe = slug.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'tool';
  const dir = path.join(path.dirname(getConfigPath()), 'workspaces', safe);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

function existingWorkingDir(input: string) {
  if (!fs.statSync(input).isDirectory()) throw new Error('Expected a working directory');
  return physicalPath(input);
}

export function configureHydratedAgent(flags: Flags, warnings: string[] = []): DirectCliAgentConfig {
  const adapterRaw = typeof flags.adapter === 'string' ? flags.adapter : '';
  const cliId = resolveCliId(adapterRaw);
  const executable = cliId && resolveCliBinary(cliId);
  if (!cliId || !executable)
    throw new Error(`Expected an installed adapter (${supportedCliIds.join(', ')}), got "${adapterRaw}"`);

  const profile = typeof flags.profile === 'string' ? flags.profile : undefined;
  const builtin = profile ? media[profile as keyof typeof media] : undefined;
  if (profile && !builtin) throw new Error('Expected --profile dreamina|libtv when using --adapter');

  const rawBin = typeof flags.bin === 'string' ? flags.bin : builtin?.bin;
  if (!rawBin) throw new Error('Expected --bin <executable>');
  const bin = findExecutable(rawBin);
  if (!bin) throw new Error(`Executable not found: ${rawBin}`);

  const name = String(typeof flags.name === 'string' && flags.name.trim() ? flags.name.trim() : builtin?.name || '');
  if (!name) throw new Error('Expected --name <name>');

  if (flags.cwd !== undefined && typeof flags.cwd !== 'string') throw new Error('Expected a directory after --cwd');
  const workingDir = flags.cwd
    ? existingWorkingDir(flags.cwd)
    : defaultHydratedWorkspace(profile || path.basename(bin));

  const permission = flags.permission ?? 'full-access';
  if (!['workspace-write', 'read-only', 'full-access'].includes(String(permission)))
    throw new Error('Unknown permission mode');
  const requestedTurnMode = parseTurnMode(flags['turn-mode']);
  const requestedConcurrency = parseConcurrency(flags.concurrency);

  const timeoutMs =
    flags['timeout-ms'] !== undefined
      ? typeof flags['timeout-ms'] === 'string' && flags['timeout-ms'].trim()
        ? Number(flags['timeout-ms'])
        : Number.NaN
      : undefined;
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
  )
    throw new Error('Invalid --timeout-ms');

  const skills = resolveSkillPaths(flags.skill, profile);
  const instructions = typeof flags.instructions === 'string' && flags.instructions.trim()
    ? flags.instructions.trim()
    : undefined;
  const hydration: ToolHydrationSpec = {
    bin,
    ...(skills.length ? { skills } : {}),
    ...(instructions ? { instructions } : {}),
  };

  const config = loadCliConfig();
  const agents = config.localAgents ?? [];
  const existing = agents.find(
    (a) => a.name === name && a.cliId === cliId && a.hydration?.bin === bin,
  );
  const runtime = { ...existing?.runtime, ...runtimeOverrides(flags) };
  validateDirectRuntime(cliId, runtime);

  const turnMode = requestedTurnMode ?? existing?.turnMode ?? 'parallel';
  const concurrency = requestedConcurrency ?? existing?.concurrency;
  const isolatedWorkspace =
    runtime.workspaceMode === 'worktree' || runtime.workspaceMode === 'worktree-auto';
  if (requestedTurnMode === 'parallel' && permission !== 'read-only' && !isolatedWorkspace) {
    warnings.push(
      `--turn-mode parallel with --permission ${permission} allows concurrent turns to modify the same working directory (${workingDir}).`,
    );
  }

  const agent: DirectCliAgentConfig = {
    externalId: existing?.externalId ?? `direct-${cliId}-${randomUUID()}`,
    cliId,
    executable,
    workingDir,
    name,
    permissionMode: permission as PermissionMode,
    ...(turnMode ? { turnMode } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(runtime && Object.keys(runtime).length ? { runtime } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    hydration,
  };
  if (existing) agents[agents.indexOf(existing)] = agent;
  else agents.push(agent);
  saveCliConfig({ localAgents: agents });
  return agent;
}

export function configureAgents(flags: Flags, warnings: string[] = []) {
  const config = loadCliConfig();
  const agents = config.localAgents ?? [];
  if (flags.cwd !== undefined && typeof flags.cwd !== 'string') throw new Error('Expected a directory after --cwd');
  const workingDir = existingWorkingDir(String(flags.cwd || '.'));
  const preset = flags.preset === undefined ? undefined : resolveDirectPreset(flags, warnings);
  const permission = preset?.permissionMode ?? flags.permission;
  if (
    permission !== undefined &&
    !['workspace-write', 'read-only', 'full-access'].includes(String(permission))
  )
    throw new Error('Unknown permission mode');
  const requestedTurnMode = parseTurnMode(flags['turn-mode']);
  const requestedConcurrency = parseConcurrency(flags.concurrency);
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
    const effectivePermission = (permission || existing?.permissionMode || 'workspace-write') as PermissionMode;
    const effectiveTurnMode = requestedTurnMode ?? existing?.turnMode ?? 'parallel';
    const effectiveConcurrency = requestedConcurrency ?? existing?.concurrency;
    const isolatedWorkspace =
      runtime?.workspaceMode === 'worktree' || runtime?.workspaceMode === 'worktree-auto';
    if (requestedTurnMode === 'parallel' && effectivePermission !== 'read-only' && !isolatedWorkspace) {
      warnings.push(
        `--turn-mode parallel with --permission ${effectivePermission} allows concurrent turns to modify the same working directory (${workingDir}).`,
      );
    }
    const agent: DirectCliAgentConfig = {
      externalId: existing?.externalId ?? `direct-${cliId}-${randomUUID()}`,
      cliId,
      executable,
      workingDir,
      name: String(name || existing?.name || `${cliId} (${os.hostname()})`),
      permissionMode: effectivePermission,
      ...(effectiveTurnMode ? { turnMode: effectiveTurnMode } : {}),
      ...(effectiveConcurrency !== undefined ? { concurrency: effectiveConcurrency } : {}),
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
  const checkPiModel = () => {
    const cliConfig = loadCliConfig();
    const serverOverride = typeof flags.server === 'string' ? flags.server : undefined;
    const tokenOverride =
      (typeof flags['bot-token'] === 'string' ? flags['bot-token'] : undefined) ||
      (typeof flags.token === 'string' ? flags.token : undefined);
    resolvePiModel({
      ...cliConfig,
      serverUrl: serverOverride || process.env.BUBAI_URL || cliConfig.serverUrl,
      token: tokenOverride || process.env.BUBAI_BOT_TOKEN || process.env.BUBAI_TOKEN || cliConfig.token,
    });
  };
  if (mode === 'pi') {
    checkPiModel();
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
      checkPiModel();
      return { mode: 'pi' };
    }
    if (!available.length && mode === 'auto') {
      checkPiModel();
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
          checkPiModel();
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
