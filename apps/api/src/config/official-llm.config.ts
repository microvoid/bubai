import type { AppEnvConfig } from './env.schema.js';

export type OfficialLlmQuotaMode = 'off' | 'shadow' | 'enforce';

export interface OfficialLlmConfig {
  enabled: boolean;
  provider: 'bubai';
  defaultModel: 'bubai-default';
  upstreamModel: string;
  baseUrl: string;
  apiKey?: string;
  displayName: string;
  quotaMode: OfficialLlmQuotaMode;
  gatewayBasePath: '/api/auth/llm/v1';
  vision: false;
}

export class OfficialLlmConfigResolver {
  static readonly DEFAULT_BASE_URL = 'https://api.deepseek.com';
  static readonly DEFAULT_UPSTREAM_MODEL = 'deepseek-chat';
  static readonly DEFAULT_DISPLAY_NAME = 'BubAI Assistant';

  static resolve(env: AppEnvConfig): OfficialLlmConfig {
    const apiKey = env.BUBAI_OFFICIAL_LLM_API_KEY?.trim() || undefined;
    const rawEnabled = env.BUBAI_OFFICIAL_LLM_ENABLED?.trim().toLowerCase();
    const explicitlyDisabled = rawEnabled === 'false' || rawEnabled === '0';
    const enabled = Boolean(apiKey) && !explicitlyDisabled;

    return {
      enabled,
      provider: 'bubai',
      defaultModel: 'bubai-default',
      upstreamModel:
        env.BUBAI_OFFICIAL_LLM_MODEL?.trim() || OfficialLlmConfigResolver.DEFAULT_UPSTREAM_MODEL,
      baseUrl:
        env.BUBAI_OFFICIAL_LLM_BASE_URL?.trim().replace(/\/+$/, '') ||
        OfficialLlmConfigResolver.DEFAULT_BASE_URL,
      ...(apiKey ? { apiKey } : {}),
      displayName:
        env.BUBAI_OFFICIAL_LLM_DISPLAY_NAME?.trim() ||
        OfficialLlmConfigResolver.DEFAULT_DISPLAY_NAME,
      quotaMode: env.BUBAI_OFFICIAL_LLM_QUOTA_MODE,
      gatewayBasePath: '/api/auth/llm/v1',
      vision: false,
    };
  }
}
