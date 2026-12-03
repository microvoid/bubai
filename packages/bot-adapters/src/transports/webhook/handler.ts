import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import type { StandardTurnEvent, TurnResult } from '../../core/types.js';
import {
  createWebhookOutboundClient,
  type WebhookOutboundClient,
  type WebhookPostMessageInput,
} from './outbound.js';
import { verifyWebhookSignature } from './verify.js';

export interface WebhookExecutionContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface WebhookTurnContext {
  event: StandardTurnEvent;
  request: Request;
  outbound: WebhookOutboundClient;
  progress: (snapshot: AgentProgressSnapshot) => Promise<void>;
  reply: (content: string, options?: Omit<WebhookPostMessageInput, 'content'>) => Promise<unknown>;
}

export interface WebhookHandlerOptions {
  secret?: string;
  botToken?: string;
  fetch?: typeof fetch;
  /**
   * - `background` (default): returns HTTP 202 immediately and executes `onTurn` via `ctx.waitUntil`
   *   (ideal for Cloudflare Workers and long-running VPS turns).
   * - `sync`: awaits `onTurn` before returning HTTP 200.
   */
  mode?: 'background' | 'sync';
  onTurn: (ctx: WebhookTurnContext) => Promise<TurnResult | string | void> | TurnResult | string | void;
  onError?: (error: unknown, event: StandardTurnEvent) => void;
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isStandardTurnEvent(value: unknown): value is StandardTurnEvent {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === 'turn.requested' &&
    typeof candidate.eventId === 'string' &&
    typeof candidate.turnId === 'string' &&
    typeof candidate.botId === 'string' &&
    typeof candidate.outboundApi === 'object' &&
    candidate.outboundApi !== null
  );
}

export function createWebhookHandler(options: WebhookHandlerOptions) {
  const mode = options.mode ?? 'background';

  async function executeTurn(event: StandardTurnEvent, request: Request): Promise<void> {
    let settled = false;
    const rawOutbound = createWebhookOutboundClient(event, {
      botToken: options.botToken,
      fetch: options.fetch,
    });

    const outbound: WebhookOutboundClient = {
      async postMessage(input) {
        if (!input.standalone) settled = true;
        return rawOutbound.postMessage(input);
      },
      async reply(content, opts) {
        if (!opts?.standalone) settled = true;
        return rawOutbound.reply(content, opts);
      },
      pushProgress: rawOutbound.pushProgress,
      async completeTurn(input) {
        settled = true;
        return rawOutbound.completeTurn(input);
      },
      async fail(message, opts) {
        settled = true;
        return rawOutbound.fail(message, opts);
      },
    };

    const ctx: WebhookTurnContext = {
      event,
      request,
      outbound,
      async progress(snapshot) {
        await outbound.pushProgress(snapshot);
      },
      reply: outbound.reply,
    };

    try {
      const result = await options.onTurn(ctx);
      if (settled || result === undefined) return;
      if (typeof result === 'string') {
        await outbound.postMessage({ content: result });
        return;
      }
      if (result.status && result.status !== 'completed') {
        await outbound.completeTurn({
          content: result.content,
          status: result.status,
          attachments: result.attachments,
          adapterMeta: result.adapterMeta,
        });
      } else {
        await outbound.postMessage({
          content: result.content,
          attachments: result.attachments,
          adapterMeta: result.adapterMeta,
        });
      }
    } catch (error) {
      options.onError?.(error, event);
      if (!settled) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          await outbound.fail(message || 'Webhook agent turn failed');
        } catch (reportError) {
          options.onError?.(reportError, event);
        }
      }
    }
  }

  return async function handleWebhookRequest(
    request: Request,
    execCtx?: WebhookExecutionContext,
  ): Promise<Response> {
    if (request.method.toUpperCase() !== 'POST') {
      return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }

    const rawBody = await request.text();
    if (options.secret) {
      const signature =
        request.headers.get('x-bubai-signature') ||
        request.headers.get('x-bub-signature-256');
      const valid = await verifyWebhookSignature(options.secret, rawBody, signature);
      if (!valid) {
        return jsonResponse({ error: 'Invalid webhook signature' }, 401);
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400);
    }

    const eventHeader = request.headers.get('x-bub-event');
    if (
      eventHeader === 'workshop.ping' ||
      (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).type === 'workshop.ping')
    ) {
      return jsonResponse(
        {
          ok: true,
          pong: true,
          mode,
          eventId:
            parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).eventId === 'string'
              ? (parsed as Record<string, unknown>).eventId
              : undefined,
        },
        200,
      );
    }

    if (!isStandardTurnEvent(parsed)) {
      return jsonResponse({ error: 'Unsupported or malformed turn event' }, 400);
    }

    if (mode === 'sync') {
      await executeTurn(parsed, request);
      return jsonResponse({ ok: true, eventId: parsed.eventId, turnId: parsed.turnId }, 200);
    }

    const work = executeTurn(parsed, request);
    if (execCtx?.waitUntil) {
      execCtx.waitUntil(work);
    } else {
      void work;
    }
    return jsonResponse(
      { ok: true, accepted: true, eventId: parsed.eventId, turnId: parsed.turnId },
      202,
    );
  };
}
