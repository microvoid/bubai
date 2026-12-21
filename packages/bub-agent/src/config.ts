export type PiPermissionMode = 'read-only' | 'workspace-write' | 'full-access';

export interface PiModelConfig {
  auth?: 'byok' | 'bub-login';
  provider: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  vision?: boolean;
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
  return {
    auth: hosted ? 'bub-login' : 'byok',
    provider,
    model,
    baseUrl,
    apiKey,
    ...(vision !== undefined ? { vision } : {}),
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
