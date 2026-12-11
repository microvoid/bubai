import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AUTH_DDL } from '@bubai/auth';
import { buildPgPoolConfig, openChatDatabase, Prisma } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { PrismaChannelReadRepository } from '../channels/repositories/prisma-channel-read.repository.js';
import { PrismaVisibleReadsRepository } from '../channels/repositories/prisma-visible-reads.repository.js';
import { ChannelsService } from '../channels/services/channels.service.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { ActivityReadService } from './activity-read.service.js';
import { ActivityService } from './activity.service.js';
import { BootstrapService } from './bootstrap.service.js';

describe('DB indexes, messages.activity_at trigger, unread/activity queries, and /api/bootstrap cross-org isolation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function openTempDb() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-bootstrap-db-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return db;
  }

  it('builds hardened pg.Pool config with connectionTimeoutMillis, statement_timeout, and lock_timeout', () => {
    const cfg = buildPgPoolConfig('postgresql://user:pass@127.0.0.1:5432/bubai');
    expect(cfg.connectionTimeoutMillis).toBe(5_000);
    expect(cfg.statement_timeout).toBe(30_000);
    expect(cfg.lock_timeout).toBe(5_000);
  });

  it('creates all required partial/expression/composite indexes and maintains messages.activity_at via trigger', async () => {
    const db = await openTempDb();

    const indexRows = await db.prisma.$queryRaw<Array<{ indexname: string }>>(Prisma.sql`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `);
    const indexSet = new Set(indexRows.map((r) => r.indexname));
    for (const expectedIndex of [
      'agent_schedule_runs_running_turn_idx',
      'agent_schedule_runs_turn_idx',
      'agent_schedule_runs_running_schedule_idx',
      'async_agent_turns_active_idx',
      'async_agent_turns_settled_idx',
      'async_agent_turns_channel_idx',
      'uploads_unbound_prefix_idx',
      'channel_members_user_channel_idx',
      'member_org_user_idx',
      'messages_botmux_session_idx',
      'botmux_bindings_session_idx',
      'messages_channel_roots_activity_idx',
      'messages_channel_threads_activity_idx',
      'messages_channel_active_created_idx',
    ]) {
      expect(indexSet.has(expectedIndex), `missing index ${expectedIndex}`).toBe(true);
    }

    await db.prisma.user.create({
      data: { id: 'u-1', name: 'Alice', email: 'alice@example.com', kind: 'HUMAN' },
    });
    const channel = await db.prisma.channel.create({
      data: { name: 'general', organizationId: 'org-1', createdByUserId: 'u-1' },
    });

    const t1 = new Date('2026-12-01T10:00:00.000Z');
    const t2 = new Date('2026-12-01T10:05:00.000Z');
    const t3 = new Date('2026-12-01T10:10:00.000Z');

    // 1. Human message -> activity_at equals created_at even if updated_at is later
    const humanMsg = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderUserId: 'u-1',
        content: 'hello',
        createdAt: t1,
        updatedAt: t2,
      },
    });
    const [humanActivity] = await db.prisma.$queryRaw<Array<{ activityAt: Date }>>(Prisma.sql`
      SELECT activity_at AS "activityAt" FROM messages WHERE id = ${humanMsg.id}::uuid
    `);
    expect(humanActivity?.activityAt.toISOString()).toBe(t1.toISOString());

    // 2. Running agent placeholder -> activity_at equals created_at
    const agentMsg = await db.prisma.message.create({
      data: {
        channelId: channel.id,
        senderAgentId: 'bot-1',
        content: '',
        card: { title: 'Bot', status: 'running' },
        createdAt: t1,
        updatedAt: t2,
      },
    });
    const [runningActivity] = await db.prisma.$queryRaw<Array<{ activityAt: Date }>>(Prisma.sql`
      SELECT activity_at AS "activityAt" FROM messages WHERE id = ${agentMsg.id}::uuid
    `);
    expect(runningActivity?.activityAt.toISOString()).toBe(t1.toISOString());

    // 3. Completing agent placeholder sets card.status = 'completed' and updated_at = t3 -> trigger updates activity_at to t3
    await db.prisma.message.update({
      where: { id: agentMsg.id },
      data: {
        content: 'done',
        card: { title: 'Bot', status: 'completed' },
        updatedAt: t3,
      },
    });
    const [completedActivity] = await db.prisma.$queryRaw<Array<{ activityAt: Date }>>(Prisma.sql`
      SELECT activity_at AS "activityAt" FROM messages WHERE id = ${agentMsg.id}::uuid
    `);
    expect(completedActivity?.activityAt.toISOString()).toBe(t3.toISOString());
  });

  it('computes unread counts, LATERAL lastMessageAt, ActivityService.listActivity, and enforces /api/bootstrap cross-org SQL isolation without duplicate user.findUnique', async () => {
    const db = await openTempDb();

    // Seed two organizations + Alice (member of both) + Bob
    await db.prisma.organization.createMany({
      data: [
        { id: 'org-1', name: 'Org One', slug: 'org-1', createdAt: new Date() },
        { id: 'org-2', name: 'Org Two', slug: 'org-2', createdAt: new Date() },
      ],
    });
    await db.prisma.user.createMany({
      data: [
        { id: 'u-alice', name: 'Alice', email: 'alice@example.com', kind: 'HUMAN', locale: 'ja' },
        { id: 'u-bob', name: 'Bob', email: 'bob@example.com', kind: 'HUMAN' },
      ],
    });
    await db.prisma.member.createMany({
      data: [
        { id: 'm-1', organizationId: 'org-1', userId: 'u-alice', role: 'owner', createdAt: new Date() },
        { id: 'm-2', organizationId: 'org-2', userId: 'u-alice', role: 'owner', createdAt: new Date() },
        { id: 'm-3', organizationId: 'org-1', userId: 'u-bob', role: 'member', createdAt: new Date() },
        { id: 'm-4', organizationId: 'org-2', userId: 'u-bob', role: 'member', createdAt: new Date() },
      ],
    });

    const ch1 = await db.prisma.channel.create({
      data: { name: 'eng', organizationId: 'org-1', createdByUserId: 'u-alice' },
    });
    const ch2 = await db.prisma.channel.create({
      data: { name: 'org2-secret', organizationId: 'org-2', createdByUserId: 'u-alice' },
    });
    await db.prisma.channelMember.createMany({
      data: [
        { channelId: ch1.id, userId: 'u-alice' },
        { channelId: ch1.id, userId: 'u-bob' },
        { channelId: ch2.id, userId: 'u-alice' },
        { channelId: ch2.id, userId: 'u-bob' },
      ],
    });

    const t0 = new Date('2026-12-01T09:00:00.000Z');
    const tRead = new Date('2026-12-01T09:05:00.000Z');
    const tUnreadRoot1 = new Date('2026-12-01T09:06:00.000Z');
    const tUnreadRoot2 = new Date('2026-12-01T09:07:00.000Z');
    const tCompletedBot = new Date('2026-12-01T09:08:00.000Z');
    const tThreadOldRead = new Date('2026-12-01T09:01:00.000Z');
    const tThreadReply = new Date('2026-12-01T09:03:00.000Z'); // Earlier than channel last_read_at, later than thread_reads!

    // Alice read ch1 up to tRead
    await db.prisma.channelRead.create({
      data: { channelId: ch1.id, userId: 'u-alice', lastReadAt: tRead },
    });

    // Already-read root in ch1
    const oldRoot = await db.prisma.message.create({
      data: { channelId: ch1.id, senderUserId: 'u-bob', content: 'old root', createdAt: t0 },
    });
    // Thread on oldRoot has an older thread_reads watermark (from markRead without threads)
    await db.prisma.threadRead.create({
      data: { channelId: ch1.id, rootMessageId: oldRoot.id, userId: 'u-alice', lastReadAt: tThreadOldRead },
    });
    await db.prisma.message.create({
      data: {
        channelId: ch1.id,
        threadId: oldRoot.id,
        senderUserId: 'u-bob',
        content: 'unread thread reply @Alice',
        createdAt: tThreadReply,
      },
    });

    // Two unread roots in ch1 (1st is earliest, 2nd mentions Alice)
    const firstUnread = await db.prisma.message.create({
      data: { channelId: ch1.id, senderUserId: 'u-bob', content: 'first unread', createdAt: tUnreadRoot1 },
    });
    await db.prisma.message.create({
      data: { channelId: ch1.id, senderUserId: 'u-bob', content: 'ping @Alice please check', createdAt: tUnreadRoot2 },
    });
    // Agent message created BEFORE tRead but completed AFTER tRead -> activity_at = tCompletedBot -> MUST count as unread!
    const completedBotMsg = await db.prisma.message.create({
      data: {
        channelId: ch1.id,
        senderAgentId: 'bot-1',
        content: 'completed answer',
        card: { title: 'Bot', status: 'completed' },
        createdAt: t0,
        updatedAt: tCompletedBot,
      },
    });

    // Org 2 message that MUST NEVER leak into org-1 bootstrap or org-1 activity
    await db.prisma.message.create({
      data: { channelId: ch2.id, senderUserId: 'u-bob', content: 'secret @Alice in org-2', createdAt: tCompletedBot },
    });

    const config = { authRequired: true } as never;
    const workspaceAccess = new WorkspaceAccessPolicy(db.prisma, config);
    const channelAccess = new ChannelAccessPolicy(db.prisma, config, workspaceAccess);
    const channelReadRepo = new PrismaChannelReadRepository(db.prisma);
    const visibleReadsRepo = new PrismaVisibleReadsRepository(db.prisma);
    const visibleReads = new VisibleReadsService(visibleReadsRepo);
    const authService = {
      resolveDisplayName: (name?: string | null, email?: string | null) => name || email || 'User',
    } as unknown as AuthService;
    const channelMapper = new ChannelMapper(config);
    const broadcast = new BroadcastService(db.prisma, workspaceAccess);
    const channelsService = new ChannelsService(
      db.prisma,
      channelReadRepo,
      authService,
      workspaceAccess,
      channelAccess,
      channelMapper,
      visibleReads,
      broadcast,
      new EventEmitter2(),
    );
    const bootstrapService = new BootstrapService(
      db.prisma,
      channelReadRepo,
      config,
      workspaceAccess,
      channelAccess,
      channelMapper,
      channelsService,
    );

    const executedSql: string[] = [];
    const pglite = db.pglite!;
    const origPgliteQuery = pglite.query.bind(pglite);
    pglite.query = (async (sql: string, ...rest: unknown[]) => {
      executedSql.push(String(sql));
      return (origPgliteQuery as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
    }) as typeof pglite.query;

    const bootstrapOrg1 = await bootstrapService.getBootstrap({
      userId: 'u-alice',
      authenticated: true,
      organizationId: 'org-1',
    });

    // 1. Cross-org isolation: only org-1 channel returned, and SQL filtered channels by organization_id
    expect(bootstrapOrg1.channels.map((c) => c.id)).toEqual([ch1.id]);
    const channelSelectSql = executedSql.filter(
      (sql) => /FROM\s+"public"\."channels"/i.test(sql) || /FROM\s+"?channels"?\b/i.test(sql),
    );
    expect(channelSelectSql.length).toBeGreaterThanOrEqual(1);
    expect(channelSelectSql.some((sql) => /organization_id/i.test(sql))).toBe(true);

    // 2. Duplicate user.findUnique eliminated while still returning auth.locale
    const userSelectSql = executedSql.filter(
      (sql) => /FROM\s+"public"\."user"/i.test(sql) || /FROM\s+"user"\b/i.test(sql),
    );
    expect(userSelectSql).toHaveLength(1);
    expect(bootstrapOrg1.auth.locale).toBe('ja');

    // 3. Unread summary via indexed activity_at + DISTINCT ON (no array_agg) + LATERAL lastMessageAt
    const ch1Summary = bootstrapOrg1.channels[0]!;
    expect(ch1Summary.unreadCount).toBe(3); // firstUnread + mention root + completed bot message
    // Earliest created_at among unread roots is completedBotMsg (createdAt=t0, activityAt=tCompletedBot)
    expect(ch1Summary.firstUnreadMessageId).toBe(completedBotMsg.id);
    expect(firstUnread.id).toBeTruthy();
    expect(ch1Summary.threadUnreadCount).toBe(1); // thread reply older than channel_reads but newer than thread_reads
    expect(ch1Summary.mentionCount).toBe(2); // 1 root mention + 1 thread reply mention
    expect(ch1Summary.lastMessageAt).toBe(tUnreadRoot2.getTime()); // max(created_at) via LATERAL

    // 4. ActivityService.listActivity respects org-1 isolation and activity_at ordering
    const messageMapper = new MessageMapper({
      getReactionsForMessages: vi.fn(async () => new Map()),
    } as never);
    const activityRead = new ActivityReadService(db.prisma);
    const activityService = new ActivityService(
      db.prisma,
      authService,
      workspaceAccess,
      channelAccess,
      visibleReads,
      messageMapper,
      activityRead,
    );
    const activityOrg1 = await activityService.listActivity('u-alice', 'org-1', false);
    expect(activityOrg1.items.every((item) => item.channelId === ch1.id)).toBe(true);
    expect(activityOrg1.items.some((item) => String(item.excerpt).includes('org-2'))).toBe(false);
    expect(activityOrg1.items.some((item) => item.kind === 'mention')).toBe(true);
    expect(activityOrg1.items.some((item) => item.kind === 'thread')).toBe(true);
  });
});
