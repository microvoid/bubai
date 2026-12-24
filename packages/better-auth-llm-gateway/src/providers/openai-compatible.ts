import type {
  LlmModelDefinition,
  LlmProviderAdapter,
  LlmUpstreamRequest,
  TokenUsage,
} from '../types.js';

export interface OpenAiCompatibleProviderOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  models: ReadonlyArray<LlmModelDefinition>;
  headers?: Record<string, string>;
  injectStreamUsage?: boolean;
  chatCompletionsPath?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function extractOpenAiTokenUsage(payload: Record<string, unknown>): TokenUsage | null {
  const usage = payload.usage;
  if (!isPlainRecord(usage)) return null;
  const promptTokens = toNonNegativeInt(usage.prompt_tokens) ?? toNonNegativeInt(usage.input_tokens);
  const completionTokens =
    toNonNegativeInt(usage.completion_tokens) ?? toNonNegativeInt(usage.output_tokens);
  const rawTotal = toNonNegativeInt(usage.total_tokens);
  if (promptTokens === null && completionTokens === null && rawTotal === null) {
    return null;
  }
  const safePrompt = promptTokens ?? 0;
  const safeCompletion = completionTokens ?? 0;
  const totalTokens = rawTotal ?? safePrompt + safeCompletion;

  const promptDetails = isPlainRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : null;
  const completionDetails = isPlainRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : null;
  const cacheReadTokens =
    toNonNegativeInt(usage.prompt_cache_hit_tokens) ??
    toNonNegativeInt(promptDetails?.cached_tokens) ??
    toNonNegativeInt(usage.cache_read_input_tokens) ??
    undefined;
  const cacheWriteTokens =
    toNonNegativeInt(usage.cache_creation_input_tokens) ??
    toNonNegativeInt(promptDetails?.cache_creation_tokens) ??
    undefined;
  const reasoningTokens =
    toNonNegativeInt(completionDetails?.reasoning_tokens) ??
    toNonNegativeInt(usage.reasoning_tokens) ??
    undefined;

  return {
    promptTokens: safePrompt,
    completionTokens: safeCompletion,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function buildCompletionsUrl(baseUrl: string, customPath?: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (customPath) {
    const cleanPath = customPath.startsWith('/') ? customPath : `/${customPath}`;
    return `${trimmed}${cleanPath}`;
  }
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  if (trimmed.endsWith('/v1')) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

function clampTokenLimit(requested: unknown, cap: number | undefined): number | undefined {
  const parsed =
    typeof requested === 'number' && Number.isFinite(requested) && requested > 0
      ? Math.floor(requested)
      : undefined;
  if (cap !== undefined && Number.isFinite(cap) && cap > 0) {
    const safeCap = Math.floor(cap);
    return parsed !== undefined ? Math.min(parsed, safeCap) : safeCap;
  }
  return parsed;
}

export function openaiCompatibleProvider(
  options: OpenAiCompatibleProviderOptions,
): LlmProviderAdapter {
  const endpointUrl = buildCompletionsUrl(options.baseUrl, options.chatCompletionsPath);
  const injectStreamUsage = options.injectStreamUsage !== false;
  const modelById = new Map(options.models.map((m) => [m.id, m]));

  return {
    id: options.id,
    models: options.models,
    buildUpstreamRequest(ctx): LlmUpstreamRequest {
      const modelDef = modelById.get(ctx.logicalModel);
      const effectiveCap =
        ctx.maxOutputTokens !== undefined && modelDef?.maxOutputTokens !== undefined
          ? Math.min(ctx.maxOutputTokens, modelDef.maxOutputTokens)
          : (ctx.maxOutputTokens ?? modelDef?.maxOutputTokens);

      const upstreamBody: Record<string, unknown> = {
        ...ctx.body,
        model: ctx.upstreamModel,
      };

      const clampedMaxTokens = clampTokenLimit(ctx.body.max_tokens, effectiveCap);
      if (clampedMaxTokens !== undefined) {
        upstreamBody.max_tokens = clampedMaxTokens;
      }

      if ('max_completion_tokens' in ctx.body && ctx.body.max_completion_tokens !== undefined) {
        const clampedCompletion = clampTokenLimit(ctx.body.max_completion_tokens, effectiveCap);
        if (clampedCompletion !== undefined) {
          upstreamBody.max_completion_tokens = clampedCompletion;
        }
      }

      if (ctx.body.stream === true && injectStreamUsage) {
        const existingStreamOptions = isPlainRecord(ctx.body.stream_options)
          ? ctx.body.stream_options
          : {};
        upstreamBody.stream_options = {
          ...existingStreamOptions,
          include_usage: true,
        };
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
        ...(options.headers ?? {}),
      };

      return {
        url: endpointUrl,
        headers,
        body: JSON.stringify(upstreamBody),
      };
    },
    extractStreamUsage(sseDataJson) {
      return extractOpenAiTokenUsage(sseDataJson);
    },
    extractJsonUsage(responseJson) {
      return extractOpenAiTokenUsage(responseJson);
    },
  };
}
