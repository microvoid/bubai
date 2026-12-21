import type { LlmModelDefinition, LlmProviderAdapter } from '../types.js';
import { openaiCompatibleProvider } from './openai-compatible.js';

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_DEEPSEEK_LOGICAL_MODEL = 'bubai-default';
export const DEFAULT_DEEPSEEK_UPSTREAM_MODEL = 'deepseek-chat';
export const DEFAULT_DEEPSEEK_DISPLAY_NAME = 'BubAI Assistant';

export interface DeepSeekProviderOptions {
  apiKey: string;
  baseUrl?: string;
  logicalModel?: string;
  upstreamModel?: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  models?: ReadonlyArray<LlmModelDefinition>;
  headers?: Record<string, string>;
}

export function deepseekProvider(options: DeepSeekProviderOptions): LlmProviderAdapter {
  const models: ReadonlyArray<LlmModelDefinition> = options.models ?? [
    {
      id: options.logicalModel?.trim() || DEFAULT_DEEPSEEK_LOGICAL_MODEL,
      upstreamModel: options.upstreamModel?.trim() || DEFAULT_DEEPSEEK_UPSTREAM_MODEL,
      displayName: options.displayName?.trim() || DEFAULT_DEEPSEEK_DISPLAY_NAME,
      contextWindow: options.contextWindow ?? 65_536,
      maxOutputTokens: options.maxOutputTokens ?? 8_192,
      capabilities: {
        vision: false,
        tools: true,
        reasoning: false,
      },
    },
  ];

  return openaiCompatibleProvider({
    id: 'deepseek',
    baseUrl: options.baseUrl?.trim() || DEFAULT_DEEPSEEK_BASE_URL,
    apiKey: options.apiKey,
    models,
    injectStreamUsage: true,
    ...(options.headers ? { headers: options.headers } : {}),
  });
}
