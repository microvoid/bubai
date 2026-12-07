import { createHmac, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';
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
      outboundApi: req.outboundApi,
    };
  }

  signWebhookPayload(secret: string, body: string): string {
    return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  }

  validateWebhookUrl(
    rawUrl: string,
    allowLocal = this.config.allowLocalWebhooks,
  ): { ok: true; url: string } | { ok: false; error: string } {
    const trimmed = rawUrl.trim();
    if (!trimmed) return { ok: false, error: 'webhookUrl is empty' };
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: 'Invalid webhookUrl format' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'webhookUrl must use http or https' };
    }
    if (this.isBlockedWebhookHost(parsed.hostname, allowLocal)) {
      return { ok: false, error: `webhookUrl host "${parsed.hostname}" is not allowed` };
    }
    return { ok: true, url: parsed.toString() };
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
      const parsedHost = new URL(validated.url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (!this.config.allowLocalWebhooks && !isIP(parsedHost)) {
        const resolved = await lookup(parsedHost, { all: true });
        if (!resolved.length) {
          return { ok: false, adapterType: 'webhook', error: `Could not resolve webhook host "${parsedHost}"` };
        }
        for (const entry of resolved) {
          if (this.isBlockedWebhookHost(entry.address, false)) {
            return {
              ok: false,
              adapterType: 'webhook',
              error: `webhookUrl host "${parsedHost}" resolved to blocked IP "${entry.address}"`,
            };
          }
        }
      }
      const res = await fetch(validated.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          adapterType: 'webhook',
          error: `Webhook HTTP ${res.status}: redirects are not allowed`,
        };
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          ok: false,
          adapterType: 'webhook',
          error: `Webhook HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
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
    const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host) return true;

    if (
      host === 'metadata.google.internal' ||
      host.endsWith('.metadata.google.internal') ||
      host === 'metadata.goog' ||
      host === 'metadata' ||
      host === 'fd00:ec2::254'
    ) {
      return true;
    }

    const mappedIpv4 = this.extractMappedIpv4(host);
    const candidateIpv4 = mappedIpv4 ?? (isIP(host) === 4 ? host : null);
    if (candidateIpv4) {
      const parts = candidateIpv4.split('.').map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
      }
      const [a, b] = parts as [number, number, number, number];
      // Cloud metadata / link-local is always blocked regardless of allowLocal
      if ((a === 169 && b === 254) || candidateIpv4 === '100.100.100.200') {
        return true;
      }
      if (allowLocal) return false;
      return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
      );
    }

    if (/^fe[89ab][0-9a-f]{0,1}:/.test(host)) {
      return true;
    }
    if (allowLocal) return false;

    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.home.arpa')
    ) {
      return true;
    }

    if (isIP(host) === 6) {
      if (
        host === '::1' ||
        host === '::' ||
        /^(?:0+:){7}0*1$/.test(host) ||
        /^(?:0+:){7}0+$/.test(host) ||
        /^f[cd][0-9a-f]{0,2}:/.test(host)
      ) {
        return true;
      }
    }
    return false;
  }

  private extractMappedIpv4(host: string): string | null {
    const dotted = /^(?:::ffff:(?:0:)?|(?:0+:){5}ffff:|::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (dotted?.[1]) return dotted[1];
    const hex = /^(?:::ffff:(?:0:)?|(?:0+:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (hex?.[1] && hex[2]) {
      const hi = Number.parseInt(hex[1], 16);
      const lo = Number.parseInt(hex[2], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
    return null;
  }
}
