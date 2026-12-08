import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UnauthorizedException } from '@nestjs/common';
import { createWebhookHandler } from '@bubx/bot-adapters/transports/webhook';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopService } from './workshop.service.js';

describe('WebhookDispatcherService <-> createWebhookHandler integration', () => {
  const signingSecret = 'whsec_integration_test_secret_1234567890';
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    const handler = createWebhookHandler({
      secret: signingSecret,
      mode: 'sync',
      onTurn: async () => 'pong',
    });

    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const webReq = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method ?? 'POST',
        headers: Object.entries(req.headers).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((item) => [k, item] as [string, string]) : v ? [[k, v] as [string, string]] : [],
        ),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
      });
      const webRes = await handler(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(await webRes.text());
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}/webhook`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends signed workshop.ping, passes HMAC check on remote worker, and records delivery log', async () => {
    const createdLogs: Array<Record<string, unknown>> = [];
    const updatedInstallations: Array<Record<string, unknown>> = [];

    const mockPrisma = {
      workshopDeliveryLog: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          createdLogs.push(data);
          return data;
        }),
      },
      workshopInstallation: {
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          updatedInstallations.push(data);
          return data;
        }),
        findUnique: vi.fn(async () => ({ consecutiveFailures: 0 })),
      },
    } as never;

    const mockConfig = {
      workshopVaultMasterKey: 'integration-test-master-key',
      workshopVaultKeyVersion: 1,
      workshopAllowPrivateWebhooks: true,
    } as never;

    const vault = new SecretVaultService(mockPrisma, mockConfig);
    vi.spyOn(vault, 'getSecret').mockResolvedValue(signingSecret);

    const safeHttp = new SafeOutboundHttpService(mockConfig);
    const dispatcher = new WebhookDispatcherService(mockPrisma, vault, safeHttp);

    const result = await dispatcher.sendPing({
      id: '11111111-1111-1111-1111-111111111111',
      organizationId: 'org-1',
      endpointUrl: baseUrl,
      pluginId: 'bub.remote-cf-worker',
    });

    expect(result.ok).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.attempts).toBe(1);
    expect(result.responsePreview).toContain('"pong":true');
    expect(createdLogs).toHaveLength(1);
    expect(createdLogs[0]?.eventType).toBe('workshop.ping');
    expect(createdLogs[0]?.ok).toBe(true);
    expect(updatedInstallations[0]?.consecutiveFailures).toBe(0);
  });

  it('enforces X-Bub-Timestamp anti-replay and timestamp-bound HMAC on inbound remote-bot webhook', async () => {
    const seen = new Set<string>();
    const mockPrisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-in-1',
          organizationId: 'org-1',
          pluginId: 'bub.remote-cf-worker',
          enabled: true,
        })),
      },
      workshopDeliveryLog: {
        findFirst: vi.fn(async ({ where }: { where: { deliveryId: string } }) =>
          seen.has(where.deliveryId) ? { id: 'dup-1' } : null,
        ),
        create: vi.fn(async ({ data }: { data: { deliveryId: string } }) => {
          seen.add(data.deliveryId);
          return data;
        }),
      },
    } as never;

    const service = new WorkshopService(
      mockPrisma,
      {} as never,
      { getSecret: vi.fn(async () => signingSecret) } as never,
      new SafeOutboundHttpService({ workshopAllowPrivateWebhooks: true } as never),
      {} as never,
      { hasAdapter: () => false } as never,
    );

    const payload = { type: 'bot.callback', message: 'done' };
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const now = String(Math.floor(Date.now() / 1000));
    const old = String(Math.floor(Date.now() / 1000) - 600);
    const sign = (ts: string) =>
      `sha256=${createHmac('sha256', signingSecret)
        .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), rawBody]))
        .digest('hex')}`;

    await expect(
      service.handleInboundWebhook('inst-in-1', { 'x-bub-timestamp': old, 'x-bub-signature-256': sign(old) }, payload, rawBody),
    ).rejects.toThrow(UnauthorizedException);

    const first = await service.handleInboundWebhook(
      'inst-in-1',
      { 'x-bub-timestamp': now, 'x-bub-signature-256': sign(now) },
      payload,
      rawBody,
    );
    expect(first).toMatchObject({ ok: true, accepted: true });
    expect((first as { deliveryId: string }).deliveryId).toMatch(/^sha256:[0-9a-f]{64}$/);

    const replay = await service.handleInboundWebhook(
      'inst-in-1',
      { 'x-bub-timestamp': now, 'x-bub-signature-256': sign(now), 'x-bub-delivery-id': 'spoofed-header' },
      payload,
      rawBody,
    );
    expect(replay).toEqual({
      ok: true,
      duplicate: true,
      deliveryId: (first as { deliveryId: string }).deliveryId,
    });
  });
});
