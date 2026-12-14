import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { describe, expect, it, vi } from 'vitest';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopLogRetentionService } from './workshop-log-retention.service.js';
import { WorkshopService } from './workshop.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function signWebhook(secret: string, body: Record<string, unknown>, nowSec = Math.floor(Date.now() / 1000)) {
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
  const ts = String(nowSec);
  const sig = `sha256=${createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), rawBody]))
    .digest('hex')}`;
  return {
    rawBody,
    headers: { 'x-bub-timestamp': ts, 'x-bub-signature-256': sig },
  };
}

describe('Workshop inbound dedup split & bounded TTL retention (PGlite)', () => {
  it('keeps inbound dedup effective for 7d even after workshop_delivery_logs are cleared (bridge & webhook)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-workshop-dedup-split-'));
    const db = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      await db.prisma.user.create({
        data: { id: 'u-dedup-owner', name: 'Owner', email: 'dedup@owner.test', emailVerified: true },
      });
      const channel = await db.prisma.channel.create({
        data: {
          name: 'dedup-split-ch',
          organizationId: 'org-1',
          createdByUserId: 'u-dedup-owner',
          visibility: 'public',
          kind: 'channel',
        },
      });
      const bridgeInst = await db.prisma.workshopInstallation.create({
        data: {
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          version: '1.0.0',
          kind: 'im-bridge',
          name: 'Feishu Bridge',
          enabled: true,
          createdBy: 'u-dedup-owner',
          configJson: JSON.stringify({ targetChannelId: channel.id, threadIsolation: 'channel' }),
        },
      });
      const webhookInst = await db.prisma.workshopInstallation.create({
        data: {
          organizationId: 'org-1',
          pluginId: 'bub.remote-cf-worker',
          version: '1.0.0',
          kind: 'remote-bot',
          name: 'Remote Bot',
          enabled: true,
          createdBy: 'u-dedup-owner',
        },
      });

      const bridge = new WorkshopBridgeService(
        db.prisma,
        undefined,
        undefined,
        undefined,
        undefined,
        { authRequired: true } as never,
        { canReadChannel: vi.fn(async () => true) } as never,
        { hasWorkspaceAccess: vi.fn(async () => true) } as never,
      );
      const secret = 'whsec_dedup_decouple_secret';
      const workshop = new WorkshopService(
        db.prisma,
        {} as never,
        { getSecret: vi.fn(async () => secret) } as never,
        new SafeOutboundHttpService({ workshopAllowPrivateWebhooks: true } as never),
        {} as never,
        { hasAdapter: () => false } as never,
        undefined,
        undefined,
        { authRequired: true } as never,
      );

      const bridgeDto = {
        installationId: bridgeInst.id,
        provider: 'feishu',
        externalChatId: 'oc_decouple_1',
        externalMessageId: 'om_decouple_1',
        content: 'hello decoupled dedup',
      };
      const firstBridge = await bridge.ingestMessage('org-1', 'u-dedup-owner', bridgeDto as never);
      expect(firstBridge.duplicate).toBe(false);
      expect(firstBridge.messageId).toBeTruthy();

      const webhookBody = { type: 'bot.event', eventId: 'evt-decouple-1' };
      const signed = signWebhook(secret, webhookBody);
      const firstWebhook = await workshop.handleInboundWebhook(
        webhookInst.id,
        signed.headers,
        webhookBody,
        signed.rawBody,
      );
      expect(firstWebhook).toEqual({ ok: true, accepted: true, deliveryId: 'evt-decouple-1' });

      // Both audit logs and dedup rows exist right after ingest
      expect(await db.prisma.workshopDeliveryLog.count()).toBe(2);
      expect(await db.prisma.workshopInboundDedup.count()).toBe(2);

      // Clear all audit logs from workshop_delivery_logs
      await db.prisma.workshopDeliveryLog.deleteMany({});
      expect(await db.prisma.workshopDeliveryLog.count()).toBe(0);

      // Replaying the same bridge message within 7 days MUST still return duplicate: true with original messageId
      const replayBridge = await bridge.ingestMessage('org-1', 'u-dedup-owner', bridgeDto as never);
      expect(replayBridge).toEqual({
        ok: true,
        duplicate: true,
        channelId: channel.id,
        messageId: firstBridge.messageId,
      });
      const msgs = await db.prisma.message.findMany({ where: { channelId: channel.id } });
      expect(msgs).toHaveLength(1);

      // Replaying the same webhook deliveryId within 7 days MUST still return duplicate: true
      const replayWebhook = await workshop.handleInboundWebhook(
        webhookInst.id,
        signed.headers,
        webhookBody,
        signed.rawBody,
      );
      expect(replayWebhook).toEqual({
        ok: true,
        duplicate: true,
        deliveryId: 'evt-decouple-1',
      });
      expect(await db.prisma.workshopDeliveryLog.count()).toBe(0);
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prunes workshop_inbound_dedup (7d) and workshop_delivery_logs (30d) in bounded batches and guards re-entrancy', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-workshop-ttl-batch-'));
    const db = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      const inst = await db.prisma.workshopInstallation.create({
        data: {
          organizationId: 'org-1',
          pluginId: 'bub.feishu-bridge',
          version: '1.0.0',
          kind: 'im-bridge',
          name: 'Retention Bridge',
          enabled: true,
        },
      });

      const now = new Date('2026-06-15T00:00:00.000Z');

      // 8 expired dedup rows (>7d) + 2 fresh dedup rows (<7d)
      for (let i = 1; i <= 8; i += 1) {
        await db.prisma.workshopInboundDedup.create({
          data: {
            installationId: inst.id,
            deliveryId: `dedup-old-${i}`,
            turnId: `turn-old-${i}`,
            createdAt: new Date(now.getTime() - (8 + i) * DAY_MS),
          },
        });
      }
      for (let i = 1; i <= 2; i += 1) {
        await db.prisma.workshopInboundDedup.create({
          data: {
            installationId: inst.id,
            deliveryId: `dedup-fresh-${i}`,
            turnId: `turn-fresh-${i}`,
            createdAt: new Date(now.getTime() - i * DAY_MS),
          },
        });
      }

      // 8 expired delivery logs (>30d) + 2 fresh delivery logs (including 10d old: expired for dedup, kept for logs)
      for (let i = 1; i <= 8; i += 1) {
        await db.prisma.workshopDeliveryLog.create({
          data: {
            organizationId: 'org-1',
            installationId: inst.id,
            direction: 'inbound',
            eventType: 'bridge.feishu.message',
            deliveryId: `log-old-${i}`,
            ok: true,
            createdAt: new Date(now.getTime() - (31 + i) * DAY_MS),
          },
        });
      }
      await db.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: 'org-1',
          installationId: inst.id,
          direction: 'inbound',
          eventType: 'bridge.feishu.message',
          deliveryId: 'log-10d-kept',
          ok: true,
          createdAt: new Date(now.getTime() - 10 * DAY_MS),
        },
      });
      await db.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: 'org-1',
          installationId: inst.id,
          direction: 'outbound',
          eventType: 'bridge.feishu.reply',
          deliveryId: 'log-2d-kept',
          ok: true,
          createdAt: new Date(now.getTime() - 2 * DAY_MS),
        },
      });

      const retention = new WorkshopLogRetentionService(db.prisma);

      // Round 1: batchSize=3, maxBatches=2 -> strictly deletes 6 expired rows per table, leaves 2 expired + 2 fresh
      const round1 = await retention.pruneExpiredLogs({ now, batchSize: 3, maxBatches: 2 });
      expect(round1).toEqual({
        skipped: false,
        deletedDedupRows: 6,
        deletedDeliveryLogRows: 6,
        dedupBatches: 2,
        deliveryLogBatches: 2,
      });
      expect(await db.prisma.workshopInboundDedup.count()).toBe(4);
      expect(await db.prisma.workshopDeliveryLog.count()).toBe(4);

      // Round 2: finishes remaining 2 expired rows per table in 1 partial batch each
      const round2 = await retention.pruneExpiredLogs({ now, batchSize: 3, maxBatches: 2 });
      expect(round2).toEqual({
        skipped: false,
        deletedDedupRows: 2,
        deletedDeliveryLogRows: 2,
        dedupBatches: 1,
        deliveryLogBatches: 1,
      });

      const remainingDedup = await db.prisma.workshopInboundDedup.findMany({
        orderBy: { deliveryId: 'asc' },
      });
      expect(remainingDedup.map((r) => r.deliveryId)).toEqual(['dedup-fresh-1', 'dedup-fresh-2']);

      const remainingLogs = await db.prisma.workshopDeliveryLog.findMany({
        orderBy: { deliveryId: 'asc' },
      });
      expect(remainingLogs.map((r) => r.deliveryId)).toEqual(['log-10d-kept', 'log-2d-kept']);

      // Round 3: no-op when nothing expired remains
      const round3 = await retention.pruneExpiredLogs({ now, batchSize: 3, maxBatches: 2 });
      expect(round3).toEqual({
        skipped: false,
        deletedDedupRows: 0,
        deletedDeliveryLogRows: 0,
        dedupBatches: 0,
        deliveryLogBatches: 0,
      });

      // Re-entrancy guard skips overlapping prune calls
      let releaseSlowQuery!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowQuery = resolve;
      });
      let queryStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        queryStarted = resolve;
      });
      const slowPrisma = {
        $executeRaw: vi.fn(async () => {
          queryStarted();
          await slowGate;
          return 0;
        }),
      };
      const guardedRetention = new WorkshopLogRetentionService(slowPrisma as never);
      const firstRun = guardedRetention.pruneExpiredLogs({ now });
      await started;
      const overlappingRun = await guardedRetention.pruneExpiredLogs({ now });
      expect(overlappingRun).toEqual({
        skipped: true,
        deletedDedupRows: 0,
        deletedDeliveryLogRows: 0,
        dedupBatches: 0,
        deliveryLogBatches: 0,
      });
      releaseSlowQuery();
      expect((await firstRun).skipped).toBe(false);
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('cascades workshop_inbound_dedup on installation delete and idempotently backfills recent 7d inbound logs on upgrade', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-workshop-ddl-backfill-'));
    try {
      const instAId = '11111111-1111-4111-8111-111111111111';
      const instBId = '22222222-2222-4222-8222-222222222222';
      const recentTurnId = '33333333-3333-4333-8333-333333333333';

      // 1. Simulate a legacy DB schema with workshop_delivery_logs_inbound_unique_idx and NO workshop_inbound_dedup
      // running immediately before current DDL inside openChatDatabase.
      const legacyPreUpgradeSql = `
        CREATE TABLE workshop_installations (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          organization_id text,
          plugin_id text NOT NULL,
          version text NOT NULL,
          kind text NOT NULL,
          name text NOT NULL,
          enabled boolean NOT NULL DEFAULT true,
          config_json text NOT NULL DEFAULT '{}',
          bot_id text,
          endpoint_url text,
          transport_mode text,
          status text NOT NULL DEFAULT 'active',
          consecutive_failures integer NOT NULL DEFAULT 0,
          last_error text,
          last_tested_at timestamptz,
          created_by text,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE workshop_delivery_logs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          organization_id text,
          installation_id uuid NOT NULL REFERENCES workshop_installations(id) ON DELETE CASCADE,
          direction text NOT NULL,
          event_type text NOT NULL,
          delivery_id text NOT NULL,
          turn_id text,
          http_status integer,
          latency_ms integer,
          attempt integer NOT NULL DEFAULT 1,
          ok boolean NOT NULL DEFAULT false,
          error text,
          request_preview text,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX workshop_delivery_logs_inbound_unique_idx
          ON workshop_delivery_logs (installation_id, delivery_id)
          WHERE direction = 'inbound' AND delivery_id IS NOT NULL;

        INSERT INTO workshop_installations (id, organization_id, plugin_id, version, kind, name)
        VALUES
          ('${instAId}', 'org-1', 'bub.feishu-bridge', '1.0.0', 'im-bridge', 'Inst A'),
          ('${instBId}', 'org-1', 'bub.feishu-bridge', '1.0.0', 'im-bridge', 'Inst B');

        INSERT INTO workshop_delivery_logs (organization_id, installation_id, direction, event_type, delivery_id, turn_id, ok, created_at)
        VALUES
          ('org-1', '${instAId}', 'inbound', 'bridge.feishu.message', 'legacy-recent-1', '${recentTurnId}', true, now() - interval '2 days'),
          ('org-1', '${instAId}', 'inbound', 'bridge.feishu.message', 'legacy-stale-10d', 'turn-old', true, now() - interval '10 days'),
          ('org-1', '${instAId}', 'outbound', 'bridge.feishu.reply', 'legacy-outbound-1', 'turn-out', true, now() - interval '1 day'),
          ('org-1', '${instBId}', 'inbound', 'bridge.feishu.message', 'legacy-inst-b-1', 'turn-b', true, now() - interval '1 day');
      `;

      // 2. Run current DDL via openChatDatabase (first upgrade)
      const db1 = await openChatDatabase({
        dataDir: tmpDir,
        databaseUrl: '',
        beforeDdl: `${AUTH_DDL}\n${legacyPreUpgradeSql}`,
      });
      try {
        const backfilled = await db1.prisma.workshopInboundDedup.findMany({
          orderBy: [{ installationId: 'asc' }, { deliveryId: 'asc' }],
        });
        expect(backfilled.map((r) => ({ installationId: r.installationId, deliveryId: r.deliveryId, turnId: r.turnId }))).toEqual([
          { installationId: instAId, deliveryId: 'legacy-recent-1', turnId: recentTurnId },
          { installationId: instBId, deliveryId: 'legacy-inst-b-1', turnId: 'turn-b' },
        ]);

        // Verify legacy unique index was dropped and new retention indexes exist
        const indexes = await db1.prisma.$queryRaw<Array<{ indexname: string }>>`
          SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
        `;
        const indexSet = new Set(indexes.map((row) => row.indexname));
        expect(indexSet.has('workshop_delivery_logs_inbound_unique_idx')).toBe(false);
        expect(indexSet.has('workshop_inbound_dedup_created_at_idx')).toBe(true);
        expect(indexSet.has('workshop_delivery_logs_created_at_idx')).toBe(true);
        expect(indexSet.has('agent_schedule_runs_terminal_started_idx')).toBe(true);

        // Verify backfilled dedup record blocks replay even after workshop_delivery_logs is cleared
        const ch = await db1.prisma.channel.create({
          data: { name: 'legacy-migrated-ch', organizationId: 'org-1', visibility: 'public', kind: 'channel' },
        });
        await db1.prisma.message.create({
          data: { id: recentTurnId, channelId: ch.id, content: 'migrated message' },
        });
        await db1.prisma.workshopDeliveryLog.deleteMany({ where: { installationId: instAId } });

        const bridge = new WorkshopBridgeService(
          db1.prisma,
          undefined,
          undefined,
          undefined,
          undefined,
          { authRequired: true } as never,
          { canReadChannel: vi.fn(async () => true) } as never,
          { hasWorkspaceAccess: vi.fn(async () => true) } as never,
        );
        const replayed = await bridge.ingestMessage('org-1', 'u-owner', {
          installationId: instAId,
          provider: 'feishu',
          externalChatId: 'oc_migrated',
          externalMessageId: 'legacy-recent-1',
          content: 'duplicate after upgrade',
        } as never);
        expect(replayed).toEqual({
          ok: true,
          duplicate: true,
          channelId: ch.id,
          messageId: recentTurnId,
        });
      } finally {
        await db1.close();
      }

      // 3. Re-opening executes DDL a second time idempotently, and deleting instA cascades only instA's dedup rows
      const db2 = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
      try {
        expect(await db2.prisma.workshopInboundDedup.count()).toBe(2);

        // Cascade delete on installation A leaves installation B's dedup intact
        await db2.prisma.workshopInstallation.delete({ where: { id: instAId } });
        const remaining = await db2.prisma.workshopInboundDedup.findMany();
        expect(remaining).toHaveLength(1);
        expect(remaining[0]?.installationId).toBe(instBId);
        expect(remaining[0]?.deliveryId).toBe('legacy-inst-b-1');
      } finally {
        await db2.close();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
