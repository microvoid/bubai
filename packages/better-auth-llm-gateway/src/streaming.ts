import { extractOpenAiTokenUsage } from './providers/openai-compatible.js';
import type {
  LlmGatewayHooks,
  LlmPrincipal,
  LlmProviderAdapter,
  QuotaStore,
  ReserveResult,
  TokenUsage,
  TokenWeightFn,
} from './types.js';

export interface ProxyCompletionParams {
  provider: LlmProviderAdapter;
  logicalModel: string;
  upstreamModel: string;
  body: Record<string, unknown>;
  maxOutputTokens?: number;
  principal: LlmPrincipal;
  reservation: ReserveResult;
  promptEstimateTokens: number;
  store: QuotaStore;
  tokenWeight?: TokenWeightFn;
  hooks?: LlmGatewayHooks;
  fetchFn: typeof globalThis.fetch;
  clientSignal?: AbortSignal;
  releaseConcurrency: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function countDeltaOutputChars(parsed: Record<string, unknown>): number {
  const choices = parsed.choices;
  if (!Array.isArray(choices)) return 0;
  let chars = 0;
  for (const choice of choices) {
    if (!isPlainRecord(choice)) continue;
    const delta = isPlainRecord(choice.delta) ? choice.delta : isPlainRecord(choice.message) ? choice.message : null;
    if (!delta) continue;
    if (typeof delta.content === 'string') chars += delta.content.length;
    if (typeof delta.reasoning_content === 'string') chars += delta.reasoning_content.length;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isPlainRecord(tc) || !isPlainRecord(tc.function)) continue;
        if (typeof tc.function.name === 'string') chars += tc.function.name.length;
        if (typeof tc.function.arguments === 'string') chars += tc.function.arguments.length;
      }
    }
  }
  return chars;
}

function computeConservativeUsage(promptEstimateTokens: number, outputChars: number): TokenUsage {
  const promptTokens = Math.max(1, Math.round(promptEstimateTokens));
  const completionTokens = Math.max(1, Math.ceil(Math.max(0, outputChars) / 3));
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

function applyWeight(
  usage: TokenUsage,
  tokenWeight: TokenWeightFn | undefined,
  providerId: string,
  model: string,
): number {
  if (!tokenWeight) return Math.max(0, Math.round(usage.totalTokens));
  const weighted = tokenWeight(usage, { providerId, model });
  if (!Number.isFinite(weighted) || weighted < 0) {
    return Math.max(0, Math.round(usage.totalTokens));
  }
  return Math.round(weighted);
}

async function safeInvokeHook(fn: (() => Promise<void> | void) | undefined): Promise<void> {
  if (!fn) return;
  try {
    await fn();
  } catch {
    // Hooks must never break request settlement or response delivery.
  }
}

function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        code,
        message,
        ...(extra ?? {}),
      },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    },
  );
}

function extractUpstreamErrorMessage(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        if (isPlainRecord(parsed.error) && typeof parsed.error.message === 'string') {
          return parsed.error.message;
        }
        if (typeof parsed.message === 'string') {
          return parsed.message;
        }
      }
    } catch {
      // Fall back to generic message below.
    }
  }
  return `Upstream LLM provider responded with HTTP ${status}`;
}

export async function proxyChatCompletion(params: ProxyCompletionParams): Promise<Response> {
  const {
    provider,
    logicalModel,
    upstreamModel,
    body,
    maxOutputTokens,
    principal,
    reservation,
    promptEstimateTokens,
    store,
    tokenWeight,
    hooks,
    fetchFn,
    clientSignal,
    releaseConcurrency,
  } = params;

  const startedAt = Date.now();
  const upstreamController = new AbortController();
  let clientAborted = Boolean(clientSignal?.aborted);

  const onClientAbort = () => {
    clientAborted = true;
    upstreamController.abort();
  };
  if (clientSignal) {
    if (clientSignal.aborted) {
      upstreamController.abort();
    } else {
      clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }

  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    if (clientSignal) {
      clientSignal.removeEventListener('abort', onClientAbort);
    }
    releaseConcurrency();
  };

  const upstreamReq = provider.buildUpstreamRequest({
    logicalModel,
    upstreamModel,
    body,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    signal: upstreamController.signal,
  });

  let upstreamRes: Response;
  try {
    upstreamRes = await fetchFn(upstreamReq.url, {
      method: 'POST',
      headers: upstreamReq.headers,
      body: upstreamReq.body,
      signal: upstreamController.signal,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (clientAborted) {
      const usage = computeConservativeUsage(promptEstimateTokens, 0);
      const billedTokens = applyWeight(usage, tokenWeight, provider.id, logicalModel);
      try {
        await store.settle({
          scopeId: principal.scopeId,
          reservationId: reservation.reservationId,
          estimatedTokens: reservation.estimatedTokens,
          windows: reservation.windows,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          billedTokens,
          now: new Date(),
        });
      } finally {
        releaseOnce();
      }
      await safeInvokeHook(() =>
        hooks?.afterSettle?.({
          principal,
          providerId: provider.id,
          model: logicalModel,
          usage,
          billedTokens,
          durationMs: Date.now() - startedAt,
          aborted: true,
        }),
      );
      return jsonErrorResponse(499, 'CLIENT_ABORTED', 'Client disconnected before upstream responded');
    }

    try {
      await store.refund({
        scopeId: principal.scopeId,
        reservationId: reservation.reservationId,
        estimatedTokens: reservation.estimatedTokens,
        windows: reservation.windows,
        now: new Date(),
      });
    } finally {
      releaseOnce();
    }
    await safeInvokeHook(() =>
      hooks?.onUpstreamError?.({
        principal,
        providerId: provider.id,
        error: errMsg,
      }),
    );
    return jsonErrorResponse(502, 'LLM_UPSTREAM_ERROR', 'Upstream LLM provider request failed');
  }

  if (!upstreamRes.ok) {
    const rawError = await upstreamRes.text().catch(() => '');
    const status = upstreamRes.status;
    const message = extractUpstreamErrorMessage(rawError, status);
    try {
      await store.refund({
        scopeId: principal.scopeId,
        reservationId: reservation.reservationId,
        estimatedTokens: reservation.estimatedTokens,
        windows: reservation.windows,
        now: new Date(),
      });
    } finally {
      releaseOnce();
    }
    await safeInvokeHook(() =>
      hooks?.onUpstreamError?.({
        principal,
        providerId: provider.id,
        status,
        error: message,
      }),
    );
    const responseStatus = status >= 500 ? 502 : status;
    return jsonErrorResponse(responseStatus, 'LLM_UPSTREAM_ERROR', message, {
      upstreamStatus: status,
    });
  }

  const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
  const isStreamResponse =
    (body.stream === true || contentType.includes('text/event-stream')) && upstreamRes.body !== null;

  if (!isStreamResponse) {
    let rawBody = '';
    try {
      rawBody = await upstreamRes.text();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (clientAborted) {
        const usage = computeConservativeUsage(promptEstimateTokens, 0);
        const billedTokens = applyWeight(usage, tokenWeight, provider.id, logicalModel);
        try {
          await store.settle({
            scopeId: principal.scopeId,
            reservationId: reservation.reservationId,
            estimatedTokens: reservation.estimatedTokens,
            windows: reservation.windows,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            billedTokens,
            now: new Date(),
          });
        } finally {
          releaseOnce();
        }
        await safeInvokeHook(() =>
          hooks?.afterSettle?.({
            principal,
            providerId: provider.id,
            model: logicalModel,
            usage,
            billedTokens,
            durationMs: Date.now() - startedAt,
            aborted: true,
          }),
        );
        return jsonErrorResponse(499, 'CLIENT_ABORTED', 'Client disconnected');
      }

      try {
        await store.refund({
          scopeId: principal.scopeId,
          reservationId: reservation.reservationId,
          estimatedTokens: reservation.estimatedTokens,
          windows: reservation.windows,
          now: new Date(),
        });
      } finally {
        releaseOnce();
      }
      await safeInvokeHook(() =>
        hooks?.onUpstreamError?.({
          principal,
          providerId: provider.id,
          status: upstreamRes.status,
          error: errMsg,
        }),
      );
      return jsonErrorResponse(502, 'LLM_UPSTREAM_ERROR', 'Failed to read upstream LLM response');
    }

    let parsedJson: Record<string, unknown> | null = null;
    try {
      const candidate: unknown = JSON.parse(rawBody);
      if (isPlainRecord(candidate)) parsedJson = candidate;
    } catch {
      parsedJson = null;
    }

    const extractedUsage = parsedJson
      ? (provider.extractJsonUsage?.(parsedJson) ?? extractOpenAiTokenUsage(parsedJson))
      : null;
    const outputChars = parsedJson ? countDeltaOutputChars(parsedJson) : rawBody.length;
    const usage = extractedUsage ?? computeConservativeUsage(promptEstimateTokens, outputChars);
    const billedTokens = applyWeight(usage, tokenWeight, provider.id, logicalModel);

    try {
      await store.settle({
        scopeId: principal.scopeId,
        reservationId: reservation.reservationId,
        estimatedTokens: reservation.estimatedTokens,
        windows: reservation.windows,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        billedTokens,
        now: new Date(),
      });
    } finally {
      releaseOnce();
    }

    await safeInvokeHook(() =>
      hooks?.afterSettle?.({
        principal,
        providerId: provider.id,
        model: logicalModel,
        usage,
        billedTokens,
        durationMs: Date.now() - startedAt,
        aborted: false,
      }),
    );

    return new Response(rawBody, {
      status: upstreamRes.status,
      headers: {
        'Content-Type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  // Streaming SSE pass-through with incremental usage extraction and guaranteed settlement/refund.
  const reader = upstreamRes.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let sseLineBuffer = '';
  let observedUsage: TokenUsage | null = null;
  let outputChars = 0;
  let forwardedBytes = 0;
  let finalizePromise: Promise<void> | null = null;

  const inspectSseLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') return;
    try {
      const parsed: unknown = JSON.parse(dataStr);
      if (!isPlainRecord(parsed)) return;
      const usage =
        provider.extractStreamUsage?.(parsed) ?? extractOpenAiTokenUsage(parsed);
      if (usage) {
        observedUsage = usage;
      }
      outputChars += countDeltaOutputChars(parsed);
    } catch {
      // Ignore malformed/partial SSE payloads.
    }
  };

  const ingestChunk = (chunk: Uint8Array) => {
    forwardedBytes += chunk.byteLength;
    sseLineBuffer += decoder.decode(chunk, { stream: true });
    let nlIdx = sseLineBuffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = sseLineBuffer.slice(0, nlIdx);
      sseLineBuffer = sseLineBuffer.slice(nlIdx + 1);
      inspectSseLine(line);
      nlIdx = sseLineBuffer.indexOf('\n');
    }
  };

  const flushDecoder = () => {
    sseLineBuffer += decoder.decode();
    if (sseLineBuffer.length > 0) {
      inspectSseLine(sseLineBuffer);
      sseLineBuffer = '';
    }
  };

  const finalizeOnce = (outcome: { aborted: boolean; upstreamStreamError?: string }): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    finalizePromise = (async () => {
      flushDecoder();
      const shouldRefund =
        !outcome.aborted &&
        Boolean(outcome.upstreamStreamError) &&
        forwardedBytes === 0 &&
        observedUsage === null;

      if (shouldRefund) {
        try {
          await store.refund({
            scopeId: principal.scopeId,
            reservationId: reservation.reservationId,
            estimatedTokens: reservation.estimatedTokens,
            windows: reservation.windows,
            now: new Date(),
          });
        } finally {
          releaseOnce();
        }
        await safeInvokeHook(() =>
          hooks?.onUpstreamError?.({
            principal,
            providerId: provider.id,
            status: upstreamRes.status,
            error: outcome.upstreamStreamError ?? 'Upstream stream failed with zero output',
          }),
        );
        return;
      }

      const finalUsage =
        observedUsage ?? computeConservativeUsage(promptEstimateTokens, outputChars);
      const billedTokens = applyWeight(finalUsage, tokenWeight, provider.id, logicalModel);

      try {
        await store.settle({
          scopeId: principal.scopeId,
          reservationId: reservation.reservationId,
          estimatedTokens: reservation.estimatedTokens,
          windows: reservation.windows,
          promptTokens: finalUsage.promptTokens,
          completionTokens: finalUsage.completionTokens,
          billedTokens,
          now: new Date(),
        });
      } finally {
        releaseOnce();
      }

      await safeInvokeHook(() =>
        hooks?.afterSettle?.({
          principal,
          providerId: provider.id,
          model: logicalModel,
          usage: finalUsage,
          billedTokens,
          durationMs: Date.now() - startedAt,
          aborted: outcome.aborted,
        }),
      );
    })();
    return finalizePromise;
  };

  const onStreamClientAbort = () => {
    clientAborted = true;
    upstreamController.abort();
    void reader.cancel().catch(() => {});
    void finalizeOnce({ aborted: true });
  };
  if (clientSignal) {
    clientSignal.addEventListener('abort', onStreamClientAbort, { once: true });
  }

  const outputStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (clientSignal) {
            clientSignal.removeEventListener('abort', onStreamClientAbort);
          }
          await finalizeOnce({ aborted: clientAborted });
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          ingestChunk(value);
          controller.enqueue(value);
        }
      } catch (err) {
        if (clientSignal) {
          clientSignal.removeEventListener('abort', onStreamClientAbort);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        await finalizeOnce({
          aborted: clientAborted,
          ...(clientAborted ? {} : { upstreamStreamError: errMsg }),
        });
        if (clientAborted) {
          try {
            controller.close();
          } catch {
            // Stream may already be closed.
          }
        } else {
          controller.error(err);
        }
      }
    },
    async cancel() {
      clientAborted = true;
      if (clientSignal) {
        clientSignal.removeEventListener('abort', onStreamClientAbort);
      }
      upstreamController.abort();
      try {
        await reader.cancel();
      } catch {
        // Ignore upstream cancel errors.
      }
      await finalizeOnce({ aborted: true });
    },
  });

  return new Response(outputStream, {
    status: upstreamRes.status,
    headers: {
      'Content-Type': upstreamRes.headers.get('content-type') || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
