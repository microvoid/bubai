import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OfficialLlmInfo } from '@bubai/chat-client';
import { physicalPath } from '@bubx/bot-adapters/process';
import { withAgentAddLock } from './agent-add-lock';
import {
  loadCliConfig,
  saveCliConfig,
  type PiAgentConfig,
  type PiModelConfig,
} from './config';

export interface EnsureOfficialBotOptions {
  serverUrl: string;
  token?: string;
  cwd?: string;
  source: 'cli' | 'desktop';
  optOutFlag?: boolean;
  fetchImpl?: typeof fetch;
  configDir?: string;
  /** Optional already-probed officialLlm capability from /api/instance?authOnly=1. */
  officialLlm?: OfficialLlmInfo | null;
}

export type EnsureOfficialBotResult =
  | { action: 'skipped'; reason: 'official_llm_disabled' | 'opted_out' | 'unreachable' }
  | { action: 'reused'; agent: PiAgentConfig; officialLlm: OfficialLlmInfo }
  | { action: 'created'; agent: PiAgentConfig; officialLlm: OfficialLlmInfo };

export function officialBotExternalId(): string {
  let username = 'user';
  try {
    username = os.userInfo().username || 'user';
  } catch {
    username = process.env.USER || process.env.USERNAME || 'user';
  }
  const digest = createHash('sha256')
    .update(`${os.hostname()}\0${username}\0${os.platform()}\0${os.arch()}`)
    .digest('hex')
    .slice(0, 8);
  return `pi-official-${digest}`;
}

export async function fetchOfficialLlmCapability(
  serverUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ reachable: boolean; officialLlm: OfficialLlmInfo | null }> {
  const url = `${serverUrl.replace(/\/+$/, '')}/api/instance?authOnly=1`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      return { reachable: false, officialLlm: null };
    }
    const body = (await res.json().catch(() => ({}))) as {
      officialLlm?: Partial<OfficialLlmInfo>;
    };
    const info = body.officialLlm;
    if (!info || typeof info.enabled !== 'boolean') {
      return { reachable: true, officialLlm: null };
    }
    return {
      reachable: true,
      officialLlm: {
        enabled: info.enabled,
        provider: 'bubai',
        defaultModel: info.defaultModel || 'bubai-default',
        displayName: info.displayName || 'BubAI Assistant',
        baseUrl: info.baseUrl || '/api/auth/llm/v1',
        vision: info.vision === true,
      },
    };
  } catch {
    return { reachable: false, officialLlm: null };
  }
}

function resolveDefaultWorkingDir(source: 'cli' | 'desktop', explicitCwd?: string): string {
  const candidate = explicitCwd || (source === 'desktop' ? os.homedir() : process.cwd());
  try {
    const resolved = path.resolve(candidate);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return physicalPath(resolved);
    }
  } catch {
    // Fall back to home directory.
  }
  return physicalPath(os.homedir());
}

/**
 * Idempotently provisions the local official DeepSeek Pi Bot in `~/.bubai/config.json`.
 * Shared by both CLI (`bub login` / `bub setup`) and Desktop (`_desktop start` / `ensure-official-bot`),
 * preserving any existing BYOK `piModel` and honoring explicit `officialBotOptOut`.
 */
export async function ensureOfficialBot(
  options: EnsureOfficialBotOptions,
): Promise<EnsureOfficialBotResult> {
  if (options.optOutFlag) {
    return { action: 'skipped', reason: 'opted_out' };
  }

  const currentPre = loadCliConfig(options.configDir);
  if (currentPre.officialBotOptOut === true) {
    return { action: 'skipped', reason: 'opted_out' };
  }

  let officialLlm: OfficialLlmInfo | null;
  if (options.officialLlm !== undefined) {
    officialLlm = options.officialLlm;
  } else {
    const probe = await fetchOfficialLlmCapability(options.serverUrl, options.fetchImpl);
    if (!probe.reachable) {
      return { action: 'skipped', reason: 'unreachable' };
    }
    officialLlm = probe.officialLlm;
  }

  if (!officialLlm?.enabled) {
    return { action: 'skipped', reason: 'official_llm_disabled' };
  }

  const gatewayBaseUrl = new URL(officialLlm.baseUrl || '/api/auth/llm/v1', options.serverUrl)
    .href.replace(/\/+$/, '');

  return withAgentAddLock(async () => {
    const current = loadCliConfig(options.configDir);
    if (current.officialBotOptOut === true) {
      return { action: 'skipped', reason: 'opted_out' };
    }

    const shouldSetHostedModel = !current.piModel || current.piModel.auth === 'bub-login';
    const nextPiModel: PiModelConfig | undefined = shouldSetHostedModel
      ? {
          auth: 'bub-login',
          provider: officialLlm.provider || 'bubai',
          model: officialLlm.defaultModel || 'bubai-default',
          baseUrl: gatewayBaseUrl,
          vision: officialLlm.vision === true,
        }
      : undefined;

    const existingAgents = current.piAgents ?? [];
    const existingOfficial = existingAgents.find((a) => a.origin === 'official-default');
    if (existingOfficial) {
      if (
        nextPiModel &&
        (current.piModel?.baseUrl !== nextPiModel.baseUrl ||
          current.piModel?.model !== nextPiModel.model ||
          current.piModel?.provider !== nextPiModel.provider)
      ) {
        saveCliConfig({ piModel: nextPiModel }, options.configDir, { markSelfWrite: true });
      }
      return { action: 'reused', agent: existingOfficial, officialLlm };
    }

    const workingDir = resolveDefaultWorkingDir(options.source, options.cwd);
    const agent: PiAgentConfig = {
      externalId: officialBotExternalId(),
      name: officialLlm.displayName?.trim() || 'BubAI Assistant',
      profile: 'default',
      origin: 'official-default',
      permissionMode: 'workspace-write',
      workingDir,
    };

    saveCliConfig(
      {
        piAgents: [...existingAgents, agent],
        ...(nextPiModel ? { piModel: nextPiModel } : {}),
      },
      options.configDir,
      { markSelfWrite: true },
    );

    return { action: 'created', agent, officialLlm };
  });
}
