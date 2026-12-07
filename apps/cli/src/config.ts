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

export interface BubaiCliConfig {
  desktopBotmuxAgents?: import('./desktop-botmux').DesktopBotmuxAgentConfig[];
  desktopBindings?: Record<string, import('./desktop').DesktopBinding>;
  piModel?: PiModelConfig;
  piAgents?: PiAgentConfig[];
  serverUrl?: string;
  token?: string;
  userId?: string;
  localAgents?: DirectCliAgentConfig[];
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

export function saveCliConfig(
  patch: Partial<BubaiCliConfig>,
  overrideDir?: string,
  opts?: { clearTokenOnServerChange?: boolean },
): BubaiCliConfig {
  const file = getConfigPath(overrideDir);
  const current = loadCliConfig(overrideDir);
  const serverChanged =
    Boolean(opts?.clearTokenOnServerChange) &&
    Boolean(patch.serverUrl) &&
    Boolean(current.serverUrl) &&
    patch.serverUrl !== current.serverUrl &&
    patch.token === undefined;
  const next: BubaiCliConfig = {
    ...current,
    ...patch,
    ...(serverChanged ? { token: undefined } : {}),
  };
  if (next.token === undefined) delete next.token;
  writeJson(file, next);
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
    saveCliConfig({ localAgents: nextAgents }, overrideDir);
  });
  configWriteQueue = op.catch(() => {});
  return op;
}
