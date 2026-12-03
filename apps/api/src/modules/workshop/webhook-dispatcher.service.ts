import { createHmac, randomUUID } from 'node:crypto';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { Inject, Injectable } from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';

export interface OutboundDispatchResult {
  ok: boolean;
  deliveryId: string;
  httpStatus: number | null;
  latencyMs: number;
  attempts: number;
  error: string | null;
  responsePreview: string;
}

const CIRCUIT_BREAKER_THRESHOLD = 5;

@Injectable()
export class WebhookDispatcherService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly vault: SecretVaultService,
    private readonly safeHttp: SafeOutboundHttpService,
  ) {}

  signPayload(secret: string, rawBody: string): string {
    return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  }

  async dispatch(params: {
    installationId: string;
    organizationId: string | null;
    endpointUrl: string;
    eventType: string;
    payload: Record<string, unknown>;
    turnId?: string;
    timeoutMs?: number;
    maxAttempts?: number;
  }): Promise<OutboundDispatchResult> {
    const deliveryId = randomUUID();
    const rawBody = JSON.stringify(params.payload);
    const signingSecret = await this.vault.getSecret(params.installationId, 'signingSecret');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Bub-Event': params.eventType,
      'X-Bub-Delivery-Id': deliveryId,
      'X-Bub-Timestamp': timestamp,
    };
    if (signingSecret) {
      const sig = this.signPayload(signingSecret, rawBody);
      headers['X-Bub-Signature-256'] = sig;
      headers['X-Bubai-Signature'] = sig;
    }

    const maxAttempts = Math.max(1, Math.min(params.maxAttempts ?? 3, 4));
    let lastStatus: number | null = null;
    let lastLatency = 0;
    let lastError: string | null = null;
    let lastBody = '';
    let ok = false;
    let attempt = 0;

    for (attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const started = Date.now();
      try {
        const res = await this.safeHttp.request(params.endpointUrl, {
          method: 'POST',
          headers,
          body: rawBody,
          timeoutMs: params.timeoutMs ?? 10_000,
        });
        lastStatus = res.status;
        lastLatency = res.latencyMs;
        lastBody = res.bodyText;
        ok = res.ok;
        if (ok) {
          lastError = null;
          break;
        }
        lastError = `HTTP ${res.status}${res.bodyText ? `: ${res.bodyText.slice(0, 200)}` : ''}`;
        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable || attempt >= maxAttempts) break;
      } catch (err) {
        lastLatency = Date.now() - started;
        lastError = err instanceof Error ? err.message : String(err);
        // Do not retry SSRF / invalid URL rejections
        if (lastError.includes('Blocked') || lastError.includes('HTTPS') || lastError.includes('Invalid URL')) {
          break;
        }
        if (attempt >= maxAttempts) break;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }

    await this.prisma.workshopDeliveryLog.create({
      data: {
        organizationId: params.organizationId,
        installationId: params.installationId,
        direction: 'outbound',
        eventType: params.eventType,
        deliveryId,
        turnId: params.turnId ?? null,
        httpStatus: lastStatus,
        latencyMs: lastLatency,
        attempt,
        ok,
        error: lastError,
        requestPreview: rawBody.slice(0, 500),
      },
    });

    if (ok) {
      await this.prisma.workshopInstallation.update({
        where: { id: params.installationId },
        data: {
          status: 'active',
          consecutiveFailures: 0,
          lastError: null,
          lastTestedAt: params.eventType === 'workshop.ping' ? new Date() : undefined,
          updatedAt: new Date(),
        },
      });
    } else {
      const current = await this.prisma.workshopInstallation.findUnique({
        where: { id: params.installationId },
        select: { consecutiveFailures: true },
      });
      const failures = (current?.consecutiveFailures ?? 0) + 1;
      await this.prisma.workshopInstallation.update({
        where: { id: params.installationId },
        data: {
          consecutiveFailures: failures,
          status: failures >= CIRCUIT_BREAKER_THRESHOLD ? 'degraded' : 'active',
          lastError,
          lastTestedAt: params.eventType === 'workshop.ping' ? new Date() : undefined,
          updatedAt: new Date(),
        },
      });
    }

    return {
      ok,
      deliveryId,
      httpStatus: lastStatus,
      latencyMs: lastLatency,
      attempts: attempt,
      error: lastError,
      responsePreview: lastBody.slice(0, 300),
    };
  }

  async sendPing(installation: {
    id: string;
    organizationId: string | null;
    endpointUrl: string;
    pluginId: string;
  }): Promise<OutboundDispatchResult> {
    return this.dispatch({
      installationId: installation.id,
      organizationId: installation.organizationId,
      endpointUrl: installation.endpointUrl,
      eventType: 'workshop.ping',
      payload: {
        type: 'workshop.ping',
        eventId: randomUUID(),
        installationId: installation.id,
        pluginId: installation.pluginId,
        timestamp: Date.now(),
      },
      timeoutMs: 8_000,
      maxAttempts: 1,
    });
  }
}
