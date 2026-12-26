import { createHmac, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  isBlockedOutboundHost,
  safeOutboundRequest,
  validateOutboundUrlSync,
} from '../../../common/security/outbound-safe-http.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type {
  AgentAdapter,
  AgentRuntimePresence,
  StandardTurnEvent,
  TurnDispatchRequest,
  TurnDispatchResult,
} from './agent-adapter.interface.js';

@Injectable()
export class WebhookAgentAdapter implements AgentAdapter {
  readonly type = 'webhook' as const;
  private readonly webhookAgents = new Map<string, { url: string; capabilities?: string[] }>();

  constructor(private readonly config: AppConfigService) {}

  buildStandardTurnEvent(req: TurnDispatchRequest): StandardTurnEvent {
    return {
      eventId: `evt_${randomUUID()}`,
      type: 'turn.requested',
      botId: req.agent.id,
      externalId: req.agent.externalId,
      turnId: req.turnId,
      channel: req.channel,
      ...(req.threadId ? { threadId: req.threadId } : {}),
      triggerMessage: req.triggerMessage,
      replyTarget: {
        channelId: req.channel.id,
        ...(req.replyThreadId ? { threadId: req.replyThreadId } : {}),
        messageId: req.turnId,
      },
      ...(req.agent.systemPrompt ? { systemPrompt: req.agent.systemPrompt } : {}),
      history: req.history,
      ...(req.historyMeta ? { historyMeta: req.historyMeta } : {}),
      ...(req.channelContext ? { channelContext: req.channelContext } : {}),
      outboundApi: req.outboundApi,
      ...(req.staticServe ? { staticServe: req.staticServe } : {}),
    };
  }

  signWebhookPayload(secret: string, body: string): string {
    return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  }

  validateWebhookUrl(
    rawUrl: string,
    allowLocal = this.config.allowLocalWebhooks,
  ): { ok: true; url: string } | { ok: false; error: string } {
    const check = validateOutboundUrlSync(rawUrl, {
      allowPrivate: allowLocal,
      requireHttpsWhenNotPrivate: false,
    });
    if (!check.ok) {
      return { ok: false, error: check.reason };
    }
    return { ok: true, url: check.url.toString() };
  }

  registerWebhookAgent(agentId: string, url: string, capabilities?: string[]): void {
    this.webhookAgents.set(agentId, { url, capabilities });
  }

  unregisterWebhookAgent(agentId: string): void {
    this.webhookAgents.delete(agentId);
  }

  isAgentOnline(agentId: string): boolean {
    return this.webhookAgents.has(agentId);
  }

  getAgentPresence(agentId: string): AgentRuntimePresence | null {
    const entry = this.webhookAgents.get(agentId);
    if (!entry) return null;
    return {
      online: true,
      adapterType: 'webhook',
      capabilities: entry.capabilities ?? ['progress_steps'],
    };
  }

  async dispatchTurn(req: TurnDispatchRequest): Promise<TurnDispatchResult> {
    const webhookUrl = req.agent.webhookUrl?.trim();
    if (!webhookUrl) {
      return {
        ok: false,
        adapterType: 'webhook',
        error: `Agent ${req.agent.name} has no webhookUrl configured`,
      };
    }

    const validated = this.validateWebhookUrl(webhookUrl);
    if (!validated.ok) {
      return {
        ok: false,
        adapterType: 'webhook',
        error: validated.error,
      };
    }

    const event = this.buildStandardTurnEvent(req);
    const body = JSON.stringify(event);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-BubAI-Event': event.type,
      'X-BubAI-Event-Id': event.eventId,
    };
    if (req.agent.webhookSecret) {
      headers['X-BubAI-Signature'] = this.signWebhookPayload(req.agent.webhookSecret, body);
    }

    try {
      const res = await safeOutboundRequest(validated.url, {
        method: 'POST',
        headers,
        body,
        timeoutMs: 15_000,
        allowPrivate: this.config.allowLocalWebhooks,
        requireHttpsWhenNotPrivate: false,
        maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          adapterType: 'webhook',
          error: `Webhook HTTP ${res.status}: redirects are not allowed`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          adapterType: 'webhook',
          error: `Webhook HTTP ${res.status}${res.bodyText ? `: ${res.bodyText.slice(0, 200)}` : ''}`,
        };
      }
      return {
        ok: true,
        adapterType: 'webhook',
        adapterMeta: {
          adapter: 'webhook',
          eventId: event.eventId,
          webhookUrl,
        },
      };
    } catch (err) {
      return {
        ok: false,
        adapterType: 'webhook',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  isBlockedWebhookHost(hostname: string, allowLocal: boolean): boolean {
    return isBlockedOutboundHost(hostname, allowLocal);
  }
}
