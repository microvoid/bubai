import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopService } from './workshop.service.js';

const mockConfig = {
  workshopVaultMasterKey: 'test-master-key-32-chars-minimum',
  workshopVaultKeyVersion: 1,
  workshopAllowPrivateWebhooks: false,
} as never;

describe('SecretVaultService', () => {
  const vault = new SecretVaultService({} as never, mockConfig);

  it('encrypts and decrypts secrets roundtrip with AES-256-GCM', () => {
    const plaintext = 'whsec_super_secret_token_987654321';
    const encrypted = vault.encrypt(plaintext);
    expect(encrypted.ciphertext).not.toContain(plaintext);
    expect(encrypted.maskedValue).toBe('****4321');
    expect(vault.decrypt(encrypted)).toBe(plaintext);
  });

  it('masks short secrets safely', () => {
    expect(vault.maskValue('123456')).toBe('****');
    expect(vault.maskValue('')).toBe('');
  });
});

describe('SafeOutboundHttpService', () => {
  const http = new SafeOutboundHttpService(mockConfig);

  it('blocks non-HTTPS and private/loopback/metadata/IPv6-hex-mapped addresses by default', async () => {
    const cases = [
      'http://example.com/hook',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://100.100.100.200/latest/meta-data',
      'https://10.0.0.1/hook',
      'https://192.168.1.10/hook',
      'https://198.18.0.1/hook',
      'https://[::1]/hook',
      'https://[::ffff:7f00:0001]/hook',
      'https://[fd00:ec2::254]/latest/meta-data',
      'https://metadata.google.internal/computeMetadata/v1/',
    ];
    for (const url of cases) {
      const res = await http.validateUrl(url, false);
      expect(res.ok, `Expected ${url} to be blocked`).toBe(false);
    }
  });

  it('allows private HTTP when allowPrivateOverride is explicitly true, while still blocking cloud metadata', async () => {
    const res = await http.validateUrl('http://127.0.0.1:8787/bub/webhook', true);
    expect(res.ok).toBe(true);

    const meta = await http.validateUrl('http://169.254.169.254/latest/meta-data', true);
    expect(meta.ok).toBe(false);
  });
});

describe('Workshop inbound webhook auth & multi-tenant channel isolation', () => {
  it('WorkshopService.handleInboundWebhook requires signingSecret, fresh X-Bub-Timestamp, HMAC over timestamp.rawBody, and deterministic replay dedup', async () => {
    const installation = {
      id: 'inst-remote-1',
      organizationId: 'org-1',
      pluginId: 'bub.remote-cf-worker',
      enabled: true,
    };
    const recordedDeliveries = new Set<string>();
    const prisma = {
      workshopInstallation: { findUnique: vi.fn(async () => installation) },
      workshopDeliveryLog: {
        findFirst: vi.fn(async ({ where }: { where: { deliveryId: string } }) =>
          recordedDeliveries.has(where.deliveryId) ? { id: 'log-existing' } : null,
        ),
        create: vi.fn(async ({ data }: { data: { deliveryId: string } }) => {
          recordedDeliveries.add(data.deliveryId);
          return data;
        }),
      },
    };
    let secret: string | null = null;
    const service = new WorkshopService(
      prisma as never,
      {} as never,
      { getSecret: vi.fn(async () => secret) } as never,
      new SafeOutboundHttpService(mockConfig),
      {} as never,
      { hasAdapter: () => false } as never,
      undefined,
      undefined,
      { authRequired: true } as never,
    );

    const body = { type: 'bot.event', eventId: 'evt-1' };
    const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
    const nowSec = String(Math.floor(Date.now() / 1000));
    const sign = (sec: string, ts: string, payload: Buffer) =>
      `sha256=${createHmac('sha256', sec)
        .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), payload]))
        .digest('hex')}`;

    // Missing signingSecret -> 401
    await expect(service.handleInboundWebhook('inst-remote-1', {}, body, rawBody)).rejects.toThrow(
      UnauthorizedException,
    );

    // Configured secret, missing/invalid/expired timestamp -> 401
    secret = 'whsec_test_secret_123';
    const rawOnlySig = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    await expect(
      service.handleInboundWebhook('inst-remote-1', { 'x-bub-signature-256': rawOnlySig }, body, rawBody),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      service.handleInboundWebhook(
        'inst-remote-1',
        { 'x-bub-timestamp': 'not-a-number', 'x-bub-signature-256': rawOnlySig },
        body,
        rawBody,
      ),
    ).rejects.toThrow(UnauthorizedException);
    const expiredTs = String(Math.floor(Date.now() / 1000) - 301);
    await expect(
      service.handleInboundWebhook(
        'inst-remote-1',
        { 'x-bub-timestamp': expiredTs, 'x-bub-signature-256': sign(secret, expiredTs, rawBody) },
        body,
        rawBody,
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Signature not bound to timestamp (legacy rawBody-only HMAC) -> 401
    await expect(
      service.handleInboundWebhook(
        'inst-remote-1',
        { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': rawOnlySig },
        body,
        rawBody,
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Tampered signature -> 401
    await expect(
      service.handleInboundWebhook(
        'inst-remote-1',
        { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': 'sha256=' + '0'.repeat(64) },
        body,
        rawBody,
      ),
    ).rejects.toThrow(UnauthorizedException);

    // Valid timestamp-bound signature -> accepted, and replaying with mutated unsigned X-Bub-Delivery-Id hits duplicate
    const validSig = sign(secret, nowSec, rawBody);
    const res1 = await service.handleInboundWebhook(
      'inst-remote-1',
      { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': validSig, 'x-bub-delivery-id': 'hdr-1' },
      body,
      rawBody,
    );
    expect(res1).toEqual({ ok: true, accepted: true, deliveryId: 'evt-1' });
    const res1Replay = await service.handleInboundWebhook(
      'inst-remote-1',
      { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': validSig, 'x-bub-delivery-id': 'hdr-mutated' },
      body,
      rawBody,
    );
    expect(res1Replay).toEqual({ ok: true, duplicate: true, deliveryId: 'evt-1' });

    // Event without body.eventId uses deterministic sha256(timestamp.rawBody) for replay dedup
    const bodyNoId = { type: 'bot.ping', value: 42 };
    const rawNoId = Buffer.from(JSON.stringify(bodyNoId), 'utf8');
    const sigNoId = sign(secret, nowSec, rawNoId);
    const expectedHashId = `sha256:${createHash('sha256')
      .update(Buffer.concat([Buffer.from(`${nowSec}.`, 'utf8'), rawNoId]))
      .digest('hex')}`;
    const res2 = await service.handleInboundWebhook(
      'inst-remote-1',
      { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': sigNoId, 'x-bub-delivery-id': 'hdr-a' },
      bodyNoId,
      rawNoId,
    );
    expect(res2).toEqual({ ok: true, accepted: true, deliveryId: expectedHashId });
    const res2Replay = await service.handleInboundWebhook(
      'inst-remote-1',
      { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': sigNoId, 'x-bub-delivery-id': 'hdr-b' },
      bodyNoId,
      rawNoId,
    );
    expect(res2Replay).toEqual({ ok: true, duplicate: true, deliveryId: expectedHashId });
    expect(prisma.workshopDeliveryLog.create).toHaveBeenCalledTimes(2);
  });

  it('FeishuBridgeAdapter rejects HTTP webhook when encryptKey is missing (even if verificationToken is configured)', async () => {
    const adapterNone = new FeishuBridgeAdapter({ getSecret: vi.fn(async () => null) } as never);
    const adapterTokenOnly = new FeishuBridgeAdapter({
      getSecret: vi.fn(async (_id: string, key: string) =>
        key === 'verificationToken' ? 'ver_tok_only' : null,
      ),
    } as never);
    const now = String(Math.floor(Date.now() / 1000));
    const ctx = {
      id: 'inst-feishu-no-encrypt',
      organizationId: 'org-1',
      pluginId: 'bub.feishu-bridge',
      botId: 'bot-1',
      configJson: '{}',
      createdBy: 'u-1',
    };
    const payload = { type: 'url_verification', challenge: 'abc', token: 'ver_tok_only' };

    await expect(
      adapterNone.parseInbound(ctx, payload, { 'x-lark-request-timestamp': now }),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      adapterTokenOnly.parseInbound(ctx, payload, { 'x-lark-request-timestamp': now }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('WorkshopService & WorkshopBridgeService enforce strict non-null org isolation and targetChannelId canReadChannel', async () => {
    const targetChId = '11111111-1111-4111-8111-111111111111';
    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-null-org',
          organizationId: null as string | null,
          botId: 'bot-1',
          createdBy: 'u-creator',
          configJson: JSON.stringify({ targetChannelId: targetChId }),
        })),
      },
      workshopDeliveryLog: { findFirst: vi.fn(async () => null) },
      externalChannelBinding: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      channel: {
        findUnique: vi.fn(async () => ({
          id: targetChId,
          organizationId: 'org-1',
          kind: 'channel',
          visibility: 'private',
          archived: false,
        })),
      },
    };

    const bridge = new WorkshopBridgeService(
      prisma as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { authRequired: true } as never,
      { canReadChannel: vi.fn(async () => false) } as never,
    );

    // Null-org installation MUST NOT be accessible to org-1 or null caller when authRequired=true
    await expect(bridge.listBindings('org-1', 'inst-null-org')).rejects.toThrow(NotFoundException);
    await expect(bridge.listBindings(null, 'inst-null-org')).rejects.toThrow(NotFoundException);

    // Same-org installation with unreadable private targetChannelId MUST throw ForbiddenException
    prisma.workshopInstallation.findUnique.mockResolvedValueOnce({
      id: 'inst-org-1',
      organizationId: 'org-1',
      botId: 'bot-1',
      createdBy: 'u-nonmember',
      configJson: JSON.stringify({ targetChannelId: targetChId }),
    });
    await expect(
      bridge.ingestMessage('org-1', 'u-nonmember', {
        installationId: 'inst-org-1',
        provider: 'feishu',
        externalChatId: 'oc_1',
        externalMessageId: 'om_1',
        content: 'hello',
      } as never),
    ).rejects.toThrow(ForbiddenException);

    // WorkshopService rejects null orgId and unreadable targetChannelId on createInstallation
    const workshop = new WorkshopService(
      prisma as never,
      {
        resolvePlugin: vi.fn(async () => ({
          id: 'bub.feishu-bridge',
          version: '1.0.0',
          kind: 'im-bridge',
          name: 'Feishu',
          secretFields: ['appSecret'],
        })),
      } as never,
      { putSecret: vi.fn() } as never,
      new SafeOutboundHttpService(mockConfig),
      {} as never,
      { hasAdapter: () => true } as never,
      undefined,
      undefined,
      { authRequired: true } as never,
      {
        channelBelongsToOrg: () => true,
        canReadChannel: vi.fn(async () => false),
      } as never,
    );

    await expect(workshop.listInstallations(null)).rejects.toThrow(ForbiddenException);
    await expect(
      workshop.createInstallation('org-1', 'u-nonmember', {
        pluginId: 'bub.feishu-bridge',
        config: { targetChannelId: targetChId },
      } as never),
    ).rejects.toThrow(ForbiddenException);
  });

  it('WorkshopBridgeService re-checks existingBinding channel for archived, cross-org, and revoked actor permissions', async () => {
    const boundChannelId = '22222222-2222-4222-8222-222222222222';
    const messageCreate = vi.fn();
    const deliveryLogCreate = vi.fn();
    const channelFindUnique = vi.fn();
    const canReadChannel = vi.fn(async () => true);

    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-existing-1',
          organizationId: 'org-1',
          botId: 'bot-1',
          createdBy: 'u-creator',
          configJson: '{}',
        })),
      },
      workshopDeliveryLog: {
        findFirst: vi.fn(async () => null),
        create: deliveryLogCreate,
      },
      externalChannelBinding: {
        findUnique: vi.fn(async () => ({
          id: 'bind-existing-1',
          organizationId: 'org-1',
          installationId: 'inst-existing-1',
          platform: 'feishu',
          externalChatId: 'oc_existing',
          bubChannelId: boundChannelId,
          botId: 'bot-1',
          syncMode: 'target_channel',
        })),
      },
      channel: { findUnique: channelFindUnique },
      channelMember: { findFirst: vi.fn(async () => ({ id: 'cm-1' })), create: vi.fn() },
      message: { create: messageCreate },
    };

    const bridge = new WorkshopBridgeService(
      prisma as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { authRequired: true } as never,
      { canReadChannel } as never,
    );

    const baseDto = {
      installationId: 'inst-existing-1',
      provider: 'feishu',
      externalChatId: 'oc_existing',
      content: 'inbound test',
    };

    // 1. Archived channel -> ForbiddenException
    channelFindUnique.mockResolvedValueOnce({
      id: boundChannelId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'public',
      archived: true,
    });
    await expect(
      bridge.ingestMessage('org-1', 'u-caller', { ...baseDto, externalMessageId: 'om-arch' } as never),
    ).rejects.toThrow(ForbiddenException);

    // 2. Cross-organization channel -> ForbiddenException
    channelFindUnique.mockResolvedValueOnce({
      id: boundChannelId,
      organizationId: 'org-other',
      kind: 'channel',
      visibility: 'public',
      archived: false,
    });
    await expect(
      bridge.ingestMessage('org-1', 'u-caller', { ...baseDto, externalMessageId: 'om-org' } as never),
    ).rejects.toThrow(ForbiddenException);

    // 3. Actor lost access to bound private channel -> ForbiddenException
    channelFindUnique.mockResolvedValueOnce({
      id: boundChannelId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'private',
      archived: false,
    });
    canReadChannel.mockResolvedValueOnce(false);
    await expect(
      bridge.ingestMessage('org-1', 'u-revoked', { ...baseDto, externalMessageId: 'om-priv' } as never),
    ).rejects.toThrow(ForbiddenException);

    expect(messageCreate).not.toHaveBeenCalled();
    expect(deliveryLogCreate).not.toHaveBeenCalled();
  });

  it('WorkshopBridgeService enforces channel access check BEFORE returning duplicate result on existingBinding', async () => {
    const boundChannelId = '33333333-3333-4333-8333-333333333333';
    const channelFindUnique = vi.fn();
    const canReadChannel = vi.fn();
    const deliveryFindFirst = vi.fn(async () => ({ id: 'log-dup-1', turnId: 'msg-hist-1' }));

    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-dup-1',
          organizationId: 'org-1',
          botId: 'bot-1',
          createdBy: 'u-creator',
          configJson: '{}',
        })),
      },
      workshopDeliveryLog: {
        findFirst: deliveryFindFirst,
        create: vi.fn(),
      },
      externalChannelBinding: {
        findUnique: vi.fn(async () => ({
          id: 'bind-dup-1',
          organizationId: 'org-1',
          installationId: 'inst-dup-1',
          platform: 'feishu',
          externalChatId: 'oc_dup',
          bubChannelId: boundChannelId,
          botId: 'bot-1',
          syncMode: 'target_channel',
        })),
      },
      channel: { findUnique: channelFindUnique },
      message: {
        findUnique: vi.fn(async () => ({
          id: 'msg-hist-1',
          channelId: boundChannelId,
          deletedAt: null,
          channel: {
            id: boundChannelId,
            organizationId: 'org-1',
            kind: 'channel',
            visibility: 'private',
            archived: false,
          },
        })),
      },
    };

    const bridge = new WorkshopBridgeService(
      prisma as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { authRequired: true } as never,
      { canReadChannel } as never,
    );

    const dto = {
      installationId: 'inst-dup-1',
      provider: 'feishu',
      externalChatId: 'oc_dup',
      externalMessageId: 'om_dup_existing',
      content: 'replayed payload',
    };

    // Revoked actor on private bound channel must get CHANNEL_FORBIDDEN even when duplicate exists
    channelFindUnique.mockResolvedValueOnce({
      id: boundChannelId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'private',
      archived: false,
    });
    canReadChannel.mockResolvedValueOnce(false);

    let caughtRevoked: unknown;
    try {
      await bridge.ingestMessage('org-1', 'u-revoked', dto as never);
    } catch (err) {
      caughtRevoked = err;
    }
    expect(caughtRevoked).toBeInstanceOf(ForbiddenException);
    expect((caughtRevoked as ForbiddenException).getResponse()).toMatchObject({
      code: 'CHANNEL_FORBIDDEN',
    });
    expect(deliveryFindFirst).not.toHaveBeenCalled();

    // Archived bound channel must also get CHANNEL_FORBIDDEN even when duplicate exists
    channelFindUnique.mockResolvedValueOnce({
      id: boundChannelId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'public',
      archived: true,
    });
    await expect(bridge.ingestMessage('org-1', 'u-allowed', dto as never)).rejects.toThrow(
      ForbiddenException,
    );
    expect(deliveryFindFirst).not.toHaveBeenCalled();

    // Authorized actor passes re-check and receives historical duplicate result
    channelFindUnique.mockResolvedValueOnce({
      id: boundChannelId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'private',
      archived: false,
    });
    canReadChannel.mockResolvedValue(true);
    const dupRes = await bridge.ingestMessage('org-1', 'u-allowed', dto as never);
    expect(dupRes).toEqual({
      ok: true,
      duplicate: true,
      channelId: boundChannelId,
      messageId: 'msg-hist-1',
    });
  });

  it('WorkshopBridgeService authorizes historical duplicate.turnId actual channel even when existingBinding is null or points to another public channel', async () => {
    const publicChId = '44444444-4444-4444-8444-444444444444';
    const privateChId = '55555555-5555-4555-8555-555555555555';
    const publicCh = {
      id: publicChId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'public',
      archived: false,
    };
    const privateCh = {
      id: privateChId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'private',
      archived: false,
    };

    const bindingFindUnique = vi.fn();
    const deliveryFindFirst = vi.fn();
    const messageFindUnique = vi.fn();
    const channelFindUnique = vi.fn(async ({ where }: { where: { id: string } }) =>
      where.id === publicChId ? publicCh : where.id === privateChId ? privateCh : null,
    );
    const canReadChannel = vi.fn(async (ch: { id: string }) => ch.id === publicChId);
    let configJson = '{}';

    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-dup-cross',
          organizationId: 'org-1',
          botId: 'bot-1',
          createdBy: 'u-creator',
          configJson,
        })),
      },
      workshopDeliveryLog: { findFirst: deliveryFindFirst, create: vi.fn() },
      externalChannelBinding: { findUnique: bindingFindUnique },
      channel: { findUnique: channelFindUnique },
      message: { findUnique: messageFindUnique },
    };

    const bridge = new WorkshopBridgeService(
      prisma as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { authRequired: true } as never,
      { canReadChannel } as never,
    );

    const expectChannelForbidden = async (promise: Promise<unknown>) => {
      let caught: unknown;
      try {
        await promise;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForbiddenException);
      expect((caught as ForbiddenException).getResponse()).toMatchObject({ code: 'CHANNEL_FORBIDDEN' });
    };

    // Case 1: existingBinding=null (e.g. different externalChatId) but duplicate.turnId lives in unreadable private channel
    bindingFindUnique.mockResolvedValueOnce(null);
    deliveryFindFirst.mockResolvedValueOnce({ id: 'log-dup-priv', turnId: 'msg-priv-1' });
    messageFindUnique.mockResolvedValueOnce({
      id: 'msg-priv-1',
      channelId: privateChId,
      deletedAt: null,
      channel: privateCh,
    });
    await expectChannelForbidden(
      bridge.ingestMessage('org-1', 'u-outsider', {
        installationId: 'inst-dup-cross',
        provider: 'feishu',
        externalChatId: 'oc_other_chat',
        externalMessageId: 'om_dup_priv',
        content: 'replay probe',
      } as never),
    );

    // Case 2: existingBinding points to readable public channel A, but duplicate.turnId belongs to unreadable private channel B
    bindingFindUnique.mockResolvedValueOnce({
      id: 'bind-pub-1',
      organizationId: 'org-1',
      installationId: 'inst-dup-cross',
      platform: 'feishu',
      externalChatId: 'oc_pub_chat',
      bubChannelId: publicChId,
      botId: 'bot-1',
      syncMode: 'target_channel',
    });
    deliveryFindFirst.mockResolvedValueOnce({ id: 'log-dup-mismatch', turnId: 'msg-priv-2' });
    messageFindUnique.mockResolvedValueOnce({
      id: 'msg-priv-2',
      channelId: privateChId,
      deletedAt: null,
      channel: privateCh,
    });
    await expectChannelForbidden(
      bridge.ingestMessage('org-1', 'u-outsider', {
        installationId: 'inst-dup-cross',
        provider: 'feishu',
        externalChatId: 'oc_pub_chat',
        externalMessageId: 'om_dup_mismatch',
        content: 'replay probe mismatch',
      } as never),
    );

    // Case 3: duplicate.turnId points to deleted/missing message -> CHANNEL_FORBIDDEN
    bindingFindUnique.mockResolvedValueOnce(null);
    deliveryFindFirst.mockResolvedValueOnce({ id: 'log-dup-del', turnId: 'msg-deleted' });
    messageFindUnique.mockResolvedValueOnce({
      id: 'msg-deleted',
      channelId: publicChId,
      deletedAt: new Date(),
      channel: publicCh,
    });
    await expectChannelForbidden(
      bridge.ingestMessage('org-1', 'u-outsider', {
        installationId: 'inst-dup-cross',
        provider: 'feishu',
        externalChatId: 'oc_del_chat',
        externalMessageId: 'om_dup_del',
        content: 'replay deleted',
      } as never),
    );

    // Case 4: duplicate.turnId is null and existingBinding is null, configured targetChannelId is private/unreadable -> CHANNEL_FORBIDDEN
    configJson = JSON.stringify({ targetChannelId: privateChId });
    bindingFindUnique.mockResolvedValueOnce(null);
    deliveryFindFirst.mockResolvedValueOnce({ id: 'log-dup-null', turnId: null });
    await expectChannelForbidden(
      bridge.ingestMessage('org-1', 'u-outsider', {
        installationId: 'inst-dup-cross',
        provider: 'feishu',
        externalChatId: 'oc_no_binding',
        externalMessageId: 'om_dup_null',
        content: 'replay null turn',
      } as never),
    );
  });

  it('WorkshopService.handleInboundWebhook atomically deduplicates concurrent identical signed deliveries', async () => {
    const installation = {
      id: 'inst-remote-race',
      organizationId: 'org-1',
      pluginId: 'bub.remote-cf-worker',
      enabled: true,
    };
    const recordedDeliveries = new Set<string>();
    const prisma = {
      workshopInstallation: { findUnique: vi.fn(async () => installation) },
      workshopDeliveryLog: {
        findFirst: vi.fn(async ({ where }: { where: { deliveryId: string } }) => {
          // Simulate DB latency so concurrent requests overlap in the findFirst -> create window
          await new Promise((resolve) => setTimeout(resolve, 25));
          return recordedDeliveries.has(where.deliveryId) ? { id: 'log-existing' } : null;
        }),
        create: vi.fn(async ({ data }: { data: { deliveryId: string } }) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          recordedDeliveries.add(data.deliveryId);
          return data;
        }),
      },
    };
    const secret = 'whsec_concurrent_test_secret_456';
    const service = new WorkshopService(
      prisma as never,
      {} as never,
      { getSecret: vi.fn(async () => secret) } as never,
      new SafeOutboundHttpService(mockConfig),
      {} as never,
      { hasAdapter: () => false } as never,
      undefined,
      undefined,
      { authRequired: true } as never,
    );

    const body = { type: 'bot.event', eventId: 'evt-concurrent-1' };
    const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
    const nowSec = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${nowSec}.`, 'utf8'), rawBody]))
      .digest('hex')}`;
    const headers = { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': sig };

    const [first, second] = await Promise.all([
      service.handleInboundWebhook('inst-remote-race', headers, body, rawBody),
      service.handleInboundWebhook('inst-remote-race', headers, body, rawBody),
    ]);

    expect(prisma.workshopDeliveryLog.create).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ ok: true, accepted: true, deliveryId: 'evt-concurrent-1' });
    expect(second).toEqual({ ok: true, duplicate: true, deliveryId: 'evt-concurrent-1' });
  });

  it('WorkshopService.handleInboundWebhook does not report duplicate:true to concurrent waiters when first write fails, and maps 23505 unique errors', async () => {
    const installation = {
      id: 'inst-remote-fail',
      organizationId: 'org-1',
      pluginId: 'bub.remote-cf-worker',
      enabled: true,
    };
    let shouldFail = true;
    const prisma = {
      workshopInstallation: { findUnique: vi.fn(async () => installation) },
      workshopDeliveryLog: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: { deliveryId: string } }) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (shouldFail) throw new Error('Simulated DB write timeout');
          return data;
        }),
      },
    };
    const secret = 'whsec_waiter_fail_test_secret_789';
    const service = new WorkshopService(
      prisma as never,
      {} as never,
      { getSecret: vi.fn(async () => secret) } as never,
      new SafeOutboundHttpService(mockConfig),
      {} as never,
      { hasAdapter: () => false } as never,
      undefined,
      undefined,
      { authRequired: true } as never,
    );

    const body = { type: 'bot.event', eventId: 'evt-fail-first' };
    const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
    const nowSec = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${nowSec}.`, 'utf8'), rawBody]))
      .digest('hex')}`;
    const headers = { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': sig };

    const settled = await Promise.allSettled([
      service.handleInboundWebhook('inst-remote-fail', headers, body, rawBody),
      service.handleInboundWebhook('inst-remote-fail', headers, body, rawBody),
    ]);
    expect(settled[0].status).toBe('rejected');
    expect(settled[1].status).toBe('rejected');

    // After failure clears inflightKey, retry succeeds cleanly
    shouldFail = false;
    const retried = await service.handleInboundWebhook('inst-remote-fail', headers, body, rawBody);
    expect(retried).toEqual({ ok: true, accepted: true, deliveryId: 'evt-fail-first' });

    // Also recognizes raw PG 23505 & cause.code === '23505' unique violations as duplicate
    prisma.workshopDeliveryLog.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }));
    expect(await service.handleInboundWebhook('inst-remote-fail', headers, body, rawBody)).toEqual({
      ok: true,
      duplicate: true,
      deliveryId: 'evt-fail-first',
    });
    prisma.workshopDeliveryLog.create.mockRejectedValueOnce(
      Object.assign(new Error('wrapped dup'), { cause: { code: '23505' } }),
    );
    expect(await service.handleInboundWebhook('inst-remote-fail', headers, body, rawBody)).toEqual({
      ok: true,
      duplicate: true,
      deliveryId: 'evt-fail-first',
    });
  });

  it('enforces cross-instance inbound webhook dedup via real PGlite partial unique index while preserving outbound multi-attempt retries', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-workshop-dedup-'));
    const db = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      const installation = await db.prisma.workshopInstallation.create({
        data: {
          organizationId: 'org-1',
          pluginId: 'bub.remote-cf-worker',
          version: '1.0.0',
          kind: 'remote-bot',
          name: 'Cross-Instance Remote Bot',
          enabled: true,
        },
      });

      // Synchronize both independent instances after workshopInboundDedup.findUnique so BOTH race into DB create()
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const makeBarrierPrisma = () =>
        new Proxy(db.prisma, {
          get(target, prop, receiver) {
            if (prop === 'workshopInboundDedup') {
              return new Proxy(target.workshopInboundDedup, {
                get(dedupTarget, dedupProp, dedupReceiver) {
                  if (dedupProp === 'findUnique') {
                    return async (...args: Parameters<typeof dedupTarget.findUnique>) => {
                      const res = await dedupTarget.findUnique(...args);
                      arrived += 1;
                      if (arrived === 2) releaseBarrier();
                      await barrier;
                      return res;
                    };
                  }
                  const v = Reflect.get(dedupTarget, dedupProp, dedupReceiver);
                  return typeof v === 'function' ? v.bind(dedupTarget) : v;
                },
              });
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });

      const secret = 'whsec_pglite_cross_instance_secret';
      const makeService = () =>
        new WorkshopService(
          makeBarrierPrisma() as never,
          {} as never,
          { getSecret: vi.fn(async () => secret) } as never,
          new SafeOutboundHttpService(mockConfig),
          {} as never,
          { hasAdapter: () => false } as never,
          undefined,
          undefined,
          { authRequired: true } as never,
        );

      const serviceA = makeService();
      const serviceB = makeService();

      const body = { type: 'bot.event', eventId: 'evt-cross-instance-1' };
      const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
      const nowSec = String(Math.floor(Date.now() / 1000));
      const sig = `sha256=${createHmac('sha256', secret)
        .update(Buffer.concat([Buffer.from(`${nowSec}.`, 'utf8'), rawBody]))
        .digest('hex')}`;
      const headers = { 'x-bub-timestamp': nowSec, 'x-bub-signature-256': sig };

      const results = await Promise.all([
        serviceA.handleInboundWebhook(installation.id, headers, body, rawBody),
        serviceB.handleInboundWebhook(installation.id, headers, body, rawBody),
      ]);

      const accepted = results.filter((r) => (r as { accepted?: boolean }).accepted === true);
      const duplicates = results.filter((r) => (r as { duplicate?: boolean }).duplicate === true);
      expect(accepted).toEqual([{ ok: true, accepted: true, deliveryId: 'evt-cross-instance-1' }]);
      expect(duplicates).toEqual([{ ok: true, duplicate: true, deliveryId: 'evt-cross-instance-1' }]);

      const inboundCount = await db.prisma.workshopDeliveryLog.count({
        where: { installationId: installation.id, direction: 'inbound', deliveryId: 'evt-cross-instance-1' },
      });
      expect(inboundCount).toBe(1);
      const dedupCount = await db.prisma.workshopInboundDedup.count({
        where: { installationId: installation.id, deliveryId: 'evt-cross-instance-1' },
      });
      expect(dedupCount).toBe(1);

      // Outbound retries with identical deliveryId across multiple attempts must still succeed
      await db.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: 'org-1',
          installationId: installation.id,
          direction: 'outbound',
          eventType: 'turn.created',
          deliveryId: 'dlv-outbound-retry-1',
          attempt: 1,
          ok: false,
          httpStatus: 503,
        },
      });
      await db.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: 'org-1',
          installationId: installation.id,
          direction: 'outbound',
          eventType: 'turn.created',
          deliveryId: 'dlv-outbound-retry-1',
          attempt: 2,
          ok: true,
          httpStatus: 200,
        },
      });
      const outboundCount = await db.prisma.workshopDeliveryLog.count({
        where: { installationId: installation.id, direction: 'outbound', deliveryId: 'dlv-outbound-retry-1' },
      });
      expect(outboundCount).toBe(2);
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('WorkshopBridgeService enforces workspace & channel pre-auth, unconditionally re-verifies waiter after inflight, and propagates leader write failures', async () => {
    const boundChannelId = '66666666-6666-4666-8666-666666666666';
    const boundChannel = {
      id: boundChannelId,
      organizationId: 'org-1',
      kind: 'channel',
      visibility: 'private',
      archived: false,
    };

    let releaseLeaderWrite!: () => void;
    let leaderWriteStarted!: () => void;
    let leaderStartedPromise = new Promise<void>((resolve) => {
      leaderWriteStarted = resolve;
    });
    let leaderGate = new Promise<void>((resolve) => {
      releaseLeaderWrite = resolve;
    });
    let shouldFailWrite = false;
    let msgSeq = 0;
    let memberCanRead = true;
    let hasBinding = true;

    const prisma = {
      workshopInstallation: {
        findUnique: vi.fn(async () => ({
          id: 'inst-bridge-inflight',
          organizationId: 'org-1',
          botId: 'bot-1',
          createdBy: 'u-owner',
          configJson: JSON.stringify({ threadIsolation: 'channel' }),
        })),
      },
      externalChannelBinding: {
        findUnique: vi.fn(async () =>
          hasBinding
            ? {
                id: 'bind-inflight-1',
                organizationId: 'org-1',
                installationId: 'inst-bridge-inflight',
                platform: 'feishu',
                externalChatId: 'oc_inflight',
                bubChannelId: boundChannelId,
                botId: 'bot-1',
                syncMode: 'target_channel',
              }
            : null,
        ),
      },
      channel: { findUnique: vi.fn(async () => boundChannel) },
      channelMember: { findFirst: vi.fn(async () => ({ id: 'cm-1' })), create: vi.fn() },
      workshopDeliveryLog: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'log-claim-1', ...data })),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
          id: where.id,
          ...data,
        })),
      },
      message: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          leaderWriteStarted();
          await leaderGate;
          if (shouldFailWrite) throw new Error('Simulated bridge DB failure');
          msgSeq += 1;
          return { id: `msg-leader-${msgSeq}`, ...data };
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          channelId: boundChannelId,
          deletedAt: null,
          channel: { ...boundChannel },
        })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };

    const bridge = new WorkshopBridgeService(
      prisma as never,
      undefined,
      undefined,
      undefined,
      undefined,
      { authRequired: true } as never,
      {
        canReadChannel: vi.fn(async (_ch: unknown, userId: string | null) =>
          userId === 'u-owner' || (userId === 'u-member' && memberCanRead),
        ),
      } as never,
      {
        hasWorkspaceAccess: vi.fn(async (userId: string) => userId !== 'u-non-ws-member'),
      } as never,
    );

    const dto = {
      installationId: 'inst-bridge-inflight',
      provider: 'feishu',
      externalChatId: 'oc_inflight',
      externalMessageId: 'om_inflight_auth',
      content: 'hello concurrent',
    };

    // Start legitimate leader and pause it inside message.create (inflight)
    const leaderPromise = bridge.ingestMessage('org-1', 'u-owner', dto as never);
    await leaderStartedPromise;

    // 1. Concurrent cross-org caller MUST get NotFoundException (never 200 duplicate)
    await expect(bridge.ingestMessage('org-other', 'u-outsider', dto as never)).rejects.toThrow(NotFoundException);

    // 2. Concurrent shadow-channel caller (no binding, no targetChannelId) without workspace access gets WORKSPACE_FORBIDDEN BEFORE inflight
    hasBinding = false;
    let wsErr: unknown;
    try {
      await bridge.ingestMessage('org-1', 'u-non-ws-member', dto as never);
    } catch (err) {
      wsErr = err;
    }
    expect(wsErr).toBeInstanceOf(ForbiddenException);
    expect((wsErr as ForbiddenException).getResponse()).toMatchObject({ code: 'WORKSPACE_FORBIDDEN' });
    hasBinding = true;

    // 3. Concurrent unauthorized actor in same org MUST get ForbiddenException CHANNEL_FORBIDDEN
    let forbiddenErr: unknown;
    try {
      await bridge.ingestMessage('org-1', 'u-revoked', dto as never);
    } catch (err) {
      forbiddenErr = err;
    }
    expect(forbiddenErr).toBeInstanceOf(ForbiddenException);
    expect((forbiddenErr as ForbiddenException).getResponse()).toMatchObject({ code: 'CHANNEL_FORBIDDEN' });

    // 4. Authorized concurrent waiter completes pre-auth while leader is inflight, awaits leader, and re-verifies post-inflight
    const waiterPromise = bridge.ingestMessage('org-1', 'u-member', dto as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseLeaderWrite();
    const [leaderRes, waiterRes] = await Promise.all([leaderPromise, waiterPromise]);
    expect(leaderRes).toEqual({
      ok: true,
      duplicate: false,
      channelId: boundChannelId,
      messageId: 'msg-leader-1',
    });
    expect(waiterRes).toEqual({
      ok: true,
      duplicate: true,
      channelId: boundChannelId,
      messageId: 'msg-leader-1',
    });
    expect(prisma.message.create).toHaveBeenCalledTimes(1);

    // 5. Concurrent waiter passes pre-auth, then loses channel access DURING await existingInflight -> MUST throw CHANNEL_FORBIDDEN post-wait
    leaderStartedPromise = new Promise<void>((resolve) => {
      leaderWriteStarted = resolve;
    });
    leaderGate = new Promise<void>((resolve) => {
      releaseLeaderWrite = resolve;
    });
    const revokeDto = { ...dto, externalMessageId: 'om_inflight_mid_revoke' };
    const revokeLeader = bridge.ingestMessage('org-1', 'u-owner', revokeDto as never);
    await leaderStartedPromise;
    const revokedMidWaiter = bridge.ingestMessage('org-1', 'u-member', revokeDto as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Revoke u-member's channel read permission while awaiting leader
    memberCanRead = false;
    releaseLeaderWrite();
    expect(await revokeLeader).toEqual({
      ok: true,
      duplicate: false,
      channelId: boundChannelId,
      messageId: 'msg-leader-2',
    });
    let midRevokeErr: unknown;
    try {
      await revokedMidWaiter;
    } catch (err) {
      midRevokeErr = err;
    }
    expect(midRevokeErr).toBeInstanceOf(ForbiddenException);
    expect((midRevokeErr as ForbiddenException).getResponse()).toMatchObject({ code: 'CHANNEL_FORBIDDEN' });
    memberCanRead = true;

    // 6. Concurrent waiter passes pre-auth, then channel is archived DURING await existingInflight -> MUST throw CHANNEL_FORBIDDEN post-wait
    leaderStartedPromise = new Promise<void>((resolve) => {
      leaderWriteStarted = resolve;
    });
    leaderGate = new Promise<void>((resolve) => {
      releaseLeaderWrite = resolve;
    });
    const archiveDto = { ...dto, externalMessageId: 'om_inflight_mid_archive' };
    const archiveLeader = bridge.ingestMessage('org-1', 'u-owner', archiveDto as never);
    await leaderStartedPromise;
    const archiveMidWaiter = bridge.ingestMessage('org-1', 'u-member', archiveDto as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    boundChannel.archived = true;
    releaseLeaderWrite();
    expect(await archiveLeader).toEqual({
      ok: true,
      duplicate: false,
      channelId: boundChannelId,
      messageId: 'msg-leader-3',
    });
    await expect(archiveMidWaiter).rejects.toThrow(ForbiddenException);
    boundChannel.archived = false;

    // 7. When leader write fails, concurrent waiter MUST reject (never return duplicate: true)
    shouldFailWrite = true;
    leaderStartedPromise = new Promise<void>((resolve) => {
      leaderWriteStarted = resolve;
    });
    leaderGate = new Promise<void>((resolve) => {
      releaseLeaderWrite = resolve;
    });
    const failDto = { ...dto, externalMessageId: 'om_inflight_fail' };
    const failLeader = bridge.ingestMessage('org-1', 'u-owner', failDto as never);
    await leaderStartedPromise;
    const failWaiter = bridge.ingestMessage('org-1', 'u-member', failDto as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseLeaderWrite();
    const settled = await Promise.allSettled([failLeader, failWaiter]);
    expect(settled[0].status).toBe('rejected');
    expect(settled[1].status).toBe('rejected');

    // After failure cleans up inflightKey, subsequent retry succeeds
    shouldFailWrite = false;
    leaderGate = Promise.resolve();
    const retryRes = await bridge.ingestMessage('org-1', 'u-owner', failDto as never);
    expect(retryRes).toEqual({
      ok: true,
      duplicate: false,
      channelId: boundChannelId,
      messageId: 'msg-leader-4',
    });
  });

  it('WorkshopBridgeService atomically commits thread anchor, context backfill, main message, and delivery log in default auto mode via PGlite transaction with zero duplicates across concurrent instances', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-bridge-atomic-'));
    const db = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      await db.prisma.user.create({
        data: { id: 'u-bridge-owner', name: 'Owner', email: 'owner@bridge.test', emailVerified: true },
      });
      const channel = await db.prisma.channel.create({
        data: {
          name: 'bridge-atomic-ch',
          organizationId: 'org-1',
          createdByUserId: 'u-bridge-owner',
          visibility: 'public',
          kind: 'channel',
        },
      });
      // Default auto threadIsolation with targetChannelId -> exercises anchor + context backfill + main message
      const installation = await db.prisma.workshopInstallation.create({
        data: {
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          version: '1.0.0',
          kind: 'im-bridge',
          name: 'Atomic Auto Bridge',
          enabled: true,
          createdBy: 'u-bridge-owner',
          configJson: JSON.stringify({ targetChannelId: channel.id }),
        },
      });
      await db.prisma.externalChannelBinding.create({
        data: {
          organizationId: 'org-1',
          installationId: installation.id,
          platform: 'feishu',
          externalChatId: 'oc_atomic_auto_1',
          bubChannelId: channel.id,
          syncMode: 'target_channel',
        },
      });

      // Synchronize two independent instances after the initial workshopInboundDedup.findUnique duplicate check
      // so BOTH race into prisma.$transaction(claim inbound dedup + anchor + context + message + audit log)
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const makeBarrierPrisma = () => {
        let barrierHit = false;
        return new Proxy(db.prisma, {
          get(target, prop, receiver) {
            if (prop === 'workshopInboundDedup') {
              return new Proxy(target.workshopInboundDedup, {
                get(dedupTarget, dedupProp, dedupReceiver) {
                  if (dedupProp === 'findUnique') {
                    return async (...args: Parameters<typeof dedupTarget.findUnique>) => {
                      const res = await dedupTarget.findUnique(...args);
                      if (!barrierHit) {
                        barrierHit = true;
                        arrived += 1;
                        if (arrived === 2) releaseBarrier();
                        await barrier;
                      }
                      return res;
                    };
                  }
                  const v = Reflect.get(dedupTarget, dedupProp, dedupReceiver);
                  return typeof v === 'function' ? v.bind(dedupTarget) : v;
                },
              });
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
      };

      const emitAsync = vi.fn(async () => []);
      const messageMapper = { formatMessageRow: vi.fn((row: { id: string }) => ({ id: row.id })) };
      const makeBridge = () =>
        new WorkshopBridgeService(
          makeBarrierPrisma() as never,
          { emitAsync } as never,
          messageMapper as never,
          undefined,
          undefined,
          { authRequired: true } as never,
          { canReadChannel: vi.fn(async () => true) } as never,
          { hasWorkspaceAccess: vi.fn(async () => true) } as never,
        );

      const bridgeA = makeBridge();
      const bridgeB = makeBridge();

      const dto = {
        installationId: installation.id,
        provider: 'feishu',
        externalChatId: 'oc_atomic_auto_1',
        externalChatName: 'Project Alpha',
        externalMessageId: 'om_cross_instance_auto_1',
        content: 'single main message',
        contextMessages: [
          {
            externalMessageId: 'om_ctx_hist_1',
            senderExternalId: 'ou_alice',
            senderName: 'Alice',
            content: 'earlier context line',
          },
        ],
      };

      const results = await Promise.all([
        bridgeA.ingestMessage('org-1', 'u-bridge-owner', dto as never),
        bridgeB.ingestMessage('org-1', 'u-bridge-owner', dto as never),
      ]);

      const created = results.filter((r) => !r.duplicate);
      const duplicated = results.filter((r) => r.duplicate);
      expect(created).toHaveLength(1);
      expect(duplicated).toHaveLength(1);
      expect(created[0]?.channelId).toBe(channel.id);
      expect(duplicated[0]?.channelId).toBe(channel.id);
      expect(duplicated[0]?.messageId).toBe(created[0]?.messageId);

      // Verify exactly 1 anchor + 1 context message + 1 main message (zero duplicates of any kind)
      const allMessages = await db.prisma.message.findMany({ where: { channelId: channel.id } });
      const anchors = allMessages.filter(
        (m) => (m.adapterMeta as { bridge?: { isThreadAnchor?: boolean } } | null)?.bridge?.isThreadAnchor === true,
      );
      const backfilled = allMessages.filter(
        (m) => (m.adapterMeta as { bridge?: { backfilled?: boolean } } | null)?.bridge?.backfilled === true,
      );
      const mainMessages = allMessages.filter(
        (m) =>
          (m.adapterMeta as { bridge?: { externalMessageId?: string } } | null)?.bridge?.externalMessageId ===
          'om_cross_instance_auto_1',
      );
      expect(anchors).toHaveLength(1);
      expect(backfilled).toHaveLength(1);
      expect(mainMessages).toHaveLength(1);
      expect(allMessages).toHaveLength(3);

      const deliveryLogs = await db.prisma.workshopDeliveryLog.findMany({
        where: { installationId: installation.id, direction: 'inbound', deliveryId: 'om_cross_instance_auto_1' },
      });
      expect(deliveryLogs).toHaveLength(1);
      expect(deliveryLogs[0]?.turnId).toBe(created[0]?.messageId);

      const dedupRow = await db.prisma.workshopInboundDedup.findUnique({
        where: {
          installationId_deliveryId: {
            installationId: installation.id,
            deliveryId: 'om_cross_instance_auto_1',
          },
        },
      });
      expect(dedupRow?.turnId).toBe(created[0]?.messageId);

      // Post-commit events emitted strictly once for anchor + context + main (no duplicate or ghost events)
      expect(emitAsync).toHaveBeenCalledTimes(3);
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
