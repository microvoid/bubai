import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveModel, type PiAgentConfig, type PiModelConfig } from '@bubx/agent/config';
import { writeJson } from '@bubx/bot-adapters/transports/gateway';
import type { DirectCliAgentConfig, DirectRuntimeOptions } from '@bubx/bot-adapters/runtimes/cli';

export { writeJson };
export type { DirectCliAgentConfig, PiAgentConfig, PiModelConfig };
export type { CliId, PermissionMode, TurnMode } from '@bubx/bot-adapters/runtimes/cli';

export function resolvePiModel(config = loadCliConfig(), env = process.env) {
  return resolveModel(config, env);
}

export interface ServerProfileConfig {
  localAgents?: DirectCliAgentConfig[];
  piAgents?: PiAgentConfig[];
  desktopBindings?: Record<string, import('./desktop').DesktopBinding>;
  desktopBotmuxAgents?: import('./desktop-botmux').DesktopBotmuxAgentConfig[];
  officialBotOptOut?: boolean;
}

export interface BubaiCliConfig {
  desktopBotmuxAgents?: import('./desktop-botmux').DesktopBotmuxAgentConfig[];
  desktopBindings?: Record<string, import('./desktop').DesktopBinding>;
  piModel?: PiModelConfig;
  piAgents?: PiAgentConfig[];
  officialBotOptOut?: boolean;
  serverUrl?: string;
  token?: string;
  userId?: string;
  localAgents?: DirectCliAgentConfig[];
  serverProfiles?: Record<string, ServerProfileConfig>;
}

export function normalizeProfileServerKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(withScheme);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function getConfigPath(overrideDir?: string): string {
  const dir = overrideDir || process.env.BUBAI_CONFIG_DIR || path.join(os.homedir(), '.bubai');
  return path.join(dir, 'config.json');
}

export function loadCliConfig(overrideDir?: string): BubaiCliConfig {
  const file = getConfigPath(overrideDir);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as BubaiCliConfig;
  } catch {
    return {};
  }
}

const SELF_CONFIG_WRITE_WINDOW_MS = 5_000;
const selfConfigWrites = new Map<string, { raw: string; at: number }>();

function recordSelfConfigWrite(file: string): void {
  try {
    const resolved = path.resolve(file);
    const raw = fs.readFileSync(resolved, 'utf8');
    selfConfigWrites.set(resolved, { raw, at: Date.now() });
  } catch {
    /* ignore */
  }
}

export function shouldSkipSelfConfigReload(configFilePath: string): boolean {
  const resolved = path.resolve(configFilePath);
  const entry = selfConfigWrites.get(resolved);
  if (!entry) return false;
  if (Date.now() - entry.at > SELF_CONFIG_WRITE_WINDOW_MS) {
    selfConfigWrites.delete(resolved);
    return false;
  }
  try {
    const currentRaw = fs.readFileSync(resolved, 'utf8');
    if (currentRaw === entry.raw) {
      return true;
    }
    selfConfigWrites.delete(resolved);
    return false;
  } catch {
    return false;
  }
}

function extractServerProfile(cfg: BubaiCliConfig): ServerProfileConfig {
  const profile: ServerProfileConfig = {};
  if (cfg.localAgents !== undefined) profile.localAgents = cfg.localAgents;
  if (cfg.piAgents !== undefined) profile.piAgents = cfg.piAgents;
  if (cfg.desktopBindings !== undefined) profile.desktopBindings = cfg.desktopBindings;
  if (cfg.desktopBotmuxAgents !== undefined) profile.desktopBotmuxAgents = cfg.desktopBotmuxAgents;
  if (cfg.officialBotOptOut !== undefined) profile.officialBotOptOut = cfg.officialBotOptOut;
  return profile;
}

export function saveCliConfig(
  patch: Partial<BubaiCliConfig>,
  overrideDir?: string,
  opts?: { clearTokenOnServerChange?: boolean; markSelfWrite?: boolean },
): BubaiCliConfig {
  const file = getConfigPath(overrideDir);
  const current = loadCliConfig(overrideDir);
  const oldKey = current.serverUrl ? normalizeProfileServerKey(current.serverUrl) : '';
  const newKey = patch.serverUrl ? normalizeProfileServerKey(patch.serverUrl) : '';
  const switchingServer =
    Boolean(opts?.clearTokenOnServerChange) &&
    Boolean(oldKey) &&
    Boolean(newKey) &&
    oldKey !== newKey;

  let next: BubaiCliConfig;
  if (switchingServer) {
    const profiles: Record<string, ServerProfileConfig> = {
      ...(current.serverProfiles ?? {}),
      ...(patch.serverProfiles ?? {}),
    };
    const stashed = extractServerProfile(current);
    if (Object.keys(stashed).length > 0) {
      profiles[oldKey] = stashed;
    } else {
      delete profiles[oldKey];
    }
    if (current.serverUrl && current.serverUrl !== oldKey) {
      delete profiles[current.serverUrl];
    }
    const restored = profiles[newKey] ?? (patch.serverUrl ? profiles[patch.serverUrl] : undefined);
    next = {
      ...current,
      ...patch,
      localAgents: patch.localAgents !== undefined ? patch.localAgents : restored?.localAgents,
      piAgents: patch.piAgents !== undefined ? patch.piAgents : restored?.piAgents,
      desktopBindings: patch.desktopBindings !== undefined ? patch.desktopBindings : restored?.desktopBindings,
      desktopBotmuxAgents:
        patch.desktopBotmuxAgents !== undefined ? patch.desktopBotmuxAgents : restored?.desktopBotmuxAgents,
      officialBotOptOut:
        patch.officialBotOptOut !== undefined ? patch.officialBotOptOut : restored?.officialBotOptOut,
      ...(patch.token === undefined ? { token: undefined } : {}),
      ...(Object.keys(profiles).length > 0 ? { serverProfiles: profiles } : { serverProfiles: undefined }),
    };
  } else {
    next = {
      ...current,
      ...patch,
    };
  }

  for (const key of [
    'token',
    'localAgents',
    'piAgents',
    'desktopBindings',
    'desktopBotmuxAgents',
    'officialBotOptOut',
    'serverProfiles',
  ] as const) {
    if (next[key] === undefined) delete next[key];
  }
  writeJson(file, next);
  if (opts?.markSelfWrite) {
    recordSelfConfigWrite(file);
  }
  return next;
}

let configWriteQueue = Promise.resolve();

export function persistLocalAgentRuntime(
  externalId: string,
  runtime: DirectRuntimeOptions | undefined,
  overrideDir?: string,
): Promise<void> {
  const op = configWriteQueue.then(() => {
    const current = loadCliConfig(overrideDir);
    const localAgents = current.localAgents ?? [];
    const index = localAgents.findIndex((a) => a.externalId === externalId);
    if (index === -1) {
      throw new Error(`Local agent "${externalId}" not found in config.json`);
    }
    const existing = localAgents[index]!;
    const updated: DirectCliAgentConfig = { ...existing };
    if (runtime && Object.keys(runtime).length > 0) {
      updated.runtime = runtime;
    } else {
      delete updated.runtime;
    }
    const nextAgents = [...localAgents];
    nextAgents[index] = updated;
    saveCliConfig({ localAgents: nextAgents }, overrideDir, { markSelfWrite: true });
  });
  configWriteQueue = op.catch(() => {});
  return op;
}
