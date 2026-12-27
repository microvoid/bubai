import type { CacheRetention, ThinkingBudgets, Transport } from '@mariozechner/pi-ai';
import type { ThinkingLevel } from '@mariozechner/pi-agent-core';

export type PiPermissionMode = 'read-only' | 'workspace-write' | 'full-access';
export type PiThinkingLevel = ThinkingLevel;
export type { CacheRetention, ThinkingBudgets, Transport };

const VALID_THINKING_LEVELS = new Set<PiThinkingLevel>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);
const VALID_CACHE_RETENTIONS = new Set<CacheRetention>(['none', 'short', 'long']);
const VALID_TRANSPORTS = new Set<Transport>(['sse', 'websocket', 'websocket-cached', 'auto']);

function parseThinkingLevel(raw: string | undefined): PiThinkingLevel | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase() as PiThinkingLevel;
  return VALID_THINKING_LEVELS.has(normalized) ? normalized : undefined;
}

function parseCacheRetention(raw: string | undefined): CacheRetention | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase() as CacheRetention;
  return VALID_CACHE_RETENTIONS.has(normalized) ? normalized : undefined;
}

function parseTransport(raw: string | undefined): Transport | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase() as Transport;
  return VALID_TRANSPORTS.has(normalized) ? normalized : undefined;
}

export interface PiModelConfig {
  auth?: 'byok' | 'bub-login';
  provider: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  vision?: boolean;
  /** Requested reasoning / thinking level (`off` | `minimal` | `low` | `medium` | `high` | `xhigh`). */
  reasoning?: PiThinkingLevel;
  /** Optional per-level thinking token budgets for token-budget providers. */
  thinkingBudgets?: ThinkingBudgets;
  /** Prompt cache retention preference (`none` | `short` | `long`). */
  cacheRetention?: CacheRetention;
  /** Preferred transport (`auto` | `sse` | `websocket` | `websocket-cached`). */
  transport?: Transport;
}

export function resolveModel(
  config: { piModel?: PiModelConfig; serverUrl?: string; token?: string } = {},
  env = process.env,
): PiModelConfig {
  const stored = config.piModel;
  const provider =
    env.BUBAI_LLM_PROVIDER ||
    stored?.provider ||
    (env.ANTHROPIC_API_KEY && !env.OPENAI_API_KEY
      ? 'anthropic'
      : env.GEMINI_API_KEY && !env.OPENAI_API_KEY
        ? 'google'
        : 'openai');
  const keys: Record<string, string | undefined> = {
    openai: env.OPENAI_API_KEY,
    anthropic: env.ANTHROPIC_API_KEY,
    google: env.GEMINI_API_KEY,
  };
  const defaults: Record<string, string> = {
    openai: 'gpt-4o-mini',
    anthropic: 'claude-sonnet-4-5',
    google: 'gemini-2.5-flash',
    bubai: 'bubai-default',
  };
  const previous = stored?.provider === provider ? stored : undefined;
  const baseUrl = env.BUBAI_LLM_BASE_URL || previous?.baseUrl;
  const sameEndpoint = baseUrl === previous?.baseUrl;
  const hosted = previous?.auth === 'bub-login';
  if (
    hosted &&
    (!config.serverUrl || !baseUrl || new URL(baseUrl).origin !== new URL(config.serverUrl).origin)
  ) {
    throw new Error('A hosted model must use the logged-in BubAI server origin');
  }
  const apiKey =
    (hosted && config.token) ||
    env.BUBAI_LLM_API_KEY ||
    (sameEndpoint && previous?.apiKey) ||
    (!baseUrl && keys[provider]) ||
    undefined;
  if (!hosted && !apiKey) {
    throw new Error(
      'Set BUBAI_LLM_API_KEY or run bub config set --llm-provider <provider> --llm-model <model> --llm-api-key <key>',
    );
  }
  const model = env.BUBAI_LLM_MODEL || previous?.model || defaults[provider];
  if (!model) throw new Error('Set BUBAI_LLM_MODEL for this provider');
  const vision =
    previous?.vision !== undefined
      ? previous.vision
      : hosted || provider === 'bubai' || model === 'bubai-default'
        ? false
        : undefined;
  const reasoning = parseThinkingLevel(env.BUBAI_LLM_REASONING) ?? previous?.reasoning;
  const thinkingBudgets = previous?.thinkingBudgets;
  const cacheRetention =
    parseCacheRetention(env.BUBAI_LLM_CACHE_RETENTION) ?? previous?.cacheRetention;
  const transport = parseTransport(env.BUBAI_LLM_TRANSPORT) ?? previous?.transport;
  return {
    auth: hosted ? 'bub-login' : 'byok',
    provider,
    model,
    baseUrl,
    apiKey,
    ...(vision !== undefined ? { vision } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(thinkingBudgets !== undefined ? { thinkingBudgets } : {}),
    ...(cacheRetention !== undefined ? { cacheRetention } : {}),
    ...(transport !== undefined ? { transport } : {}),
  };
}

export interface PiAgentConfig {
  externalId: string;
  name: string;
  profile: string;
  workingDir?: string;
  bin?: string;
  skill?: string;
  timeoutMs?: number;
  permissionMode?: PiPermissionMode;
  origin?: 'official-default' | 'user';
  modelOverride?: string;
}
