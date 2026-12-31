import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, Prisma } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventNames } from '../../../common/events/event-names.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { BotTurnFollowupService } from '../../bot-api/services/bot-turn-followup.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { TurnUploadAuthGuard } from '../../uploads/guards/turn-upload-auth.guard.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { NO_REPLY_SENTINEL } from '../policies/reply.policy.js';
import { SteeredTurnTrackerService } from './steered-turn-tracker.service.js';
import { TurnCancelService } from './turn-cancel.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService, type ActiveWorkingTurnRecord } from './turn-state.service.js';
import { BotMessagesService } from '../../bot-api/services/bot-messages.service.js';

describe('Thread Steer & Coalesce real PGlite integration (TurnSettlement + BotTurnFollowup + TurnUploadAuthGuard)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function openTempDb() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-steer-coalesce-db-'));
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

  it('silently absorbing T2 with absorbedByTurnId NEVER evicts earlier running host T1, logs turn_absorbed, emits 0 mention followups, and preserves T1 settlement', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const channelId = randomUUID();
    const threadRootId = randomUUID();
    const trig1Id = randomUUID();
    const trig2Id = randomUUID();
    const t1Id = randomUUID();
    const t2Id = randomUUID();
    const botId = 'bot-steer-1';

    await prisma.channel.create({
      data: { id: channelId, name: 'steer-room', kind: 'channel', visibility: 'public', replyMode: 'follow_source' },
    });
    await prisma.channelMember.create({
      data: { id: randomUUID(), channelId, agentId: botId, autoReply: false },
    });
    await prisma.message.createMany({
      data: [
        { id: threadRootId, channelId, content: 'thread root', createdAt: new Date(1_000) },
        { id: trig1Id, channelId, threadId: threadRootId, content: 'first task', createdAt: new Date(2_000) },
        { id: trig2Id, channelId, threadId: threadRootId, content: 'steered detail', createdAt: new Date(5_000) },
      ],
    });

    const t1Ctx = {
      threadId: threadRootId,
      triggerMessageId: trig1Id,
      agentRequestId: null,
      attachmentSourceId: trig1Id,
      botId,
      botName: 'Steer Bot',
      startedAt: 2_000,
      phase: 'working' as const,
      initialAdapterMeta: null,
      nextHop: 0,
    };
    const t2Ctx = {
      threadId: threadRootId,
      triggerMessageId: trig2Id,
      agentRequestId: null,
      attachmentSourceId: trig2Id,
      botId,
      botName: 'Steer Bot',
      startedAt: 5_000,
      phase: 'connecting' as const,
      initialAdapterMeta: null,
      nextHop: 0,
    };
    await prisma.asyncAgentTurn.createMany({
      data: [
        { id: t1Id, channelId, context: t1Ctx as unknown as Prisma.InputJsonValue },
        { id: t2Id, channelId, context: t2Ctx as unknown as Prisma.InputJsonValue },
      ],
    });

    const events = new EventEmitter2();
    const emittedCreated: unknown[] = [];
    events.on(EventNames.MessageCreated, (ev) => emittedCreated.push(ev));

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (ev: { type: string; payload: Record<string, unknown> }) => {
        broadcasts.push(ev);
      }),
    };
    const settledReactions: Array<{ messageId?: string | null; status: string }> = [];
    const turnReactions = {
      settleTurnReaction: vi.fn(async (params: { messageId?: string | null; status: string }) => {
        settledReactions.push(params);
      }),
    };
    const infoLogs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const serverLogger = {
      logAgentTurnFinished: vi.fn(),
      info: vi.fn((message: string, fields?: Record<string, unknown>) => {
        infoLogs.push({ message, fields });
      }),
    };

    const turnState = new TurnStateService(
      prisma as never,
      broadcast as never,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: MessageRow) => r } as never,
      turnReactions as never,
    );
    const t1Record: ActiveWorkingTurnRecord = { ...t1Ctx, turnId: t1Id, channelId };
    const t2Record: ActiveWorkingTurnRecord = { ...t2Ctx, turnId: t2Id, channelId };
    turnState.setActiveTurn(t1Id, t1Record);
    turnState.setActiveTurn(t2Id, t2Record);

    const channelAccess = new ChannelAccessPolicy(
      prisma as never,
      { authRequired: true } as never,
      { isOrgMember: vi.fn(async () => true) } as never,
    );
    const settlement = new TurnSettlementService(
      prisma as never,
      events,
      broadcast as never,
      channelAccess,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: MessageRow) => ({ id: r.id, content: r.content }) } as never,
      turnReactions as never,
      turnState,
      new AgentMentionPolicy({ maxAgentMentionHops: 50 } as never),
      { removeTurnPermissions: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
      undefined,
      serverLogger as never,
    );

    // 1. Absorb T2 into T1 with NO_REPLY_SENTINEL + absorbedByTurnId
    const absorbOutcome = await settlement.completeActiveWorkingTurn(
      t2Record,
      {
        content: NO_REPLY_SENTINEL,
        status: 'completed',
        adapterMeta: { absorbedByTurnId: t1Id, absorbMode: 'steer' },
      },
      { requireChannelMembership: true },
    );
    expect(absorbOutcome).toEqual({ settled: true, message: null });

    // 2. CRITICAL INVARIANT: T1 MUST STILL BE ALIVE in memory & Postgres!
    expect(turnState.hasActiveTurn(t1Id)).toBe(true);
    expect(turnState.hasActiveTurn(t2Id)).toBe(false);
    const t1Row = await prisma.asyncAgentTurn.findUnique({ where: { id: t1Id } });
    const t2Row = await prisma.asyncAgentTurn.findUnique({ where: { id: t2Id } });
    expect(t1Row?.settledSilently).toBe(false);
    expect(t2Row?.settledSilently).toBe(true);

    // 3. Only T2 received agent.idle; 0 messages inserted; 0 mention followups emitted; structured turn_absorbed logged.
    expect(broadcasts.filter((b) => b.type === 'agent.idle').map((b) => b.payload.turnId)).toEqual([t2Id]);
    expect(emittedCreated).toHaveLength(0);
    expect(await prisma.message.findUnique({ where: { id: t2Id } })).toBeNull();
    expect(infoLogs).toContainEqual({
      message: 'Agent turn absorbed',
      fields: expect.objectContaining({
        event: 'turn_absorbed',
        turn_id: t2Id,
        absorbed_by_turn_id: t1Id,
        absorb_mode: 'steer',
        bot_id: botId,
        channel_id: channelId,
        thread_id: threadRootId,
      }),
    });

    // 4. Now T1 completes normally and persists its combined reply!
    const t1Outcome = await settlement.completeActiveWorkingTurn(
      t1Record,
      { content: 'Handled first task + steered detail!', status: 'completed' },
      { requireChannelMembership: true },
    );
    expect(t1Outcome).toMatchObject({ settled: true, message: { id: t1Id, content: 'Handled first task + steered detail!' } });
    expect(turnState.hasActiveTurn(t1Id)).toBe(false);
    expect(await prisma.message.findUnique({ where: { id: t1Id } })).not.toBeNull();
    expect(emittedCreated).toHaveLength(1);
  });

  it('legacy placeholder settleBotTurn with absorbedByTurnId soft-deletes placeholder, clears working reaction without premature done emoji, and logs turn_absorbed', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const channelId = randomUUID();
    const threadRootId = randomUUID();
    const trigId = randomUUID();
    const hostId = randomUUID();
    const placeholderId = randomUUID();
    const botId = 'bot-legacy-1';

    await prisma.channel.create({
      data: { id: channelId, name: 'legacy-room', kind: 'channel', visibility: 'public', replyMode: 'follow_source' },
    });
    await prisma.channelMember.create({
      data: { id: randomUUID(), channelId, agentId: botId, autoReply: false },
    });
    const placeholder = await prisma.message.create({
      data: {
        id: placeholderId,
        channelId,
        threadId: threadRootId,
        senderAgentId: botId,
        content: '',
        card: { title: 'Legacy Bot', status: 'running', triggerMessageId: trigId, startedAt: 2_000 } as unknown as Prisma.InputJsonValue,
      },
    });

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const settledReactions: Array<{ messageId?: string | null; status: string }> = [];
    const infoLogs: Array<{ message: string; fields?: Record<string, unknown> }> = [];

    const settlement = new TurnSettlementService(
      prisma as never,
      new EventEmitter2(),
      { broadcastChannel: vi.fn(async (ev: { type: string; payload: Record<string, unknown> }) => { broadcasts.push(ev); }) } as never,
      new ChannelAccessPolicy(prisma as never, { authRequired: true } as never, { isOrgMember: vi.fn(async () => true) } as never),
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: MessageRow) => r } as never,
      { settleTurnReaction: vi.fn(async (p: { messageId?: string | null; status: string }) => { settledReactions.push(p); }) } as never,
      new TurnStateService(prisma as never, { broadcastChannel: vi.fn(async () => {}) } as never, {} as never, {} as never),
      new AgentMentionPolicy({ maxAgentMentionHops: 50 } as never),
      { removeTurnPermissions: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
      undefined,
      {
        logAgentTurnFinished: vi.fn(),
        info: vi.fn((message: string, fields?: Record<string, unknown>) => { infoLogs.push({ message, fields }); }),
      } as never,
    );

    const res = await settlement.settleBotTurn(
      placeholder as unknown as MessageRow,
      {
        content: NO_REPLY_SENTINEL,
        status: 'completed',
        adapterMeta: { absorbedByTurnId: hostId, absorbMode: 'coalesce' },
      },
      { requireChannelMembership: true },
    );

    expect(res).toBeNull();
    const after = await prisma.message.findUnique({ where: { id: placeholderId } });
    expect(after?.deletedAt).not.toBeNull();
    expect(broadcasts).toContainEqual({
      type: 'message.deleted',
      payload: { id: placeholderId, channelId, threadId: threadRootId },
    });
    expect(settledReactions).toEqual([
      expect.objectContaining({ messageId: trigId, status: 'disconnected' }),
    ]);
    expect(infoLogs).toContainEqual({
      message: 'Agent turn absorbed',
      fields: expect.objectContaining({
        event: 'turn_absorbed',
        turn_id: placeholderId,
        absorbed_by_turn_id: hostId,
        absorb_mode: 'coalesce',
      }),
    });
  });

  it('BotTurnFollowupService creates fresh async turn with inherited mention hop & upload auth, while rejecting cross-channel, cross-thread, and non-member spoofing', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const chA = randomUUID();
    const chB = randomUUID();
    const threadA = randomUUID();
    const threadOther = randomUUID();
    const trigHuman = randomUUID();
    const trigBotHop2 = randomUUID();
    const trigOtherChannel = randomUUID();
    const trigOtherThread = randomUUID();
    const botA = 'bot-a';
    const botB = 'bot-b';

    await prisma.channel.createMany({
      data: [
        { id: chA, name: 'room-a', kind: 'channel', visibility: 'private', replyMode: 'follow_source' },
        { id: chB, name: 'room-b', kind: 'channel', visibility: 'private', replyMode: 'follow_source' },
      ],
    });
    await prisma.channelMember.create({
      data: { id: randomUUID(), channelId: chA, agentId: botA, autoReply: false },
    });
    await prisma.message.createMany({
      data: [
        { id: threadA, channelId: chA, content: 'thread A root', createdAt: new Date(1_000) },
        { id: threadOther, channelId: chA, content: 'thread Other root', createdAt: new Date(1_100) },
        { id: trigHuman, channelId: chA, threadId: threadA, content: 'human msg', createdAt: new Date(2_000) },
        {
          id: trigBotHop2,
          channelId: chA,
          threadId: threadA,
          senderAgentId: botB,
          content: '@bot-a please merge',
          adapterMeta: { agentMentionHop: 2 } as unknown as Prisma.InputJsonValue,
          createdAt: new Date(3_000),
        },
        { id: trigOtherChannel, channelId: chB, content: 'foreign channel msg', createdAt: new Date(3_100) },
        { id: trigOtherThread, channelId: chA, threadId: threadOther, content: 'foreign thread msg', createdAt: new Date(3_200) },
      ],
    });

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (ev: { type: string; payload: Record<string, unknown> }) => {
        broadcasts.push(ev);
      }),
    };
    const channelAccess = new ChannelAccessPolicy(
      prisma as never,
      { authRequired: true } as never,
      { isOrgMember: vi.fn(async () => true) } as never,
    );
    const turnState = new TurnStateService(prisma as never, broadcast as never, {} as never, {} as never);
    const turnReactions = { markTurnWorking: vi.fn(async () => {}) };
    const followupService = new BotTurnFollowupService(
      prisma as never,
      broadcast as never,
      channelAccess,
      {
        listAgents: vi.fn(async () => [
          { id: botA, externalId: botA, name: 'Bot A', cliId: 'antigravity', adapterType: 'gateway' },
        ]),
      } as never,
      new AgentMentionPolicy({ maxAgentMentionHops: 50 } as never),
      {
        buildHistoryForTurn: vi.fn(async () => [
          { id: threadA, sender: 'u', role: 'human', content: 'thread A root' },
          { id: trigHuman, sender: 'u', role: 'human', content: 'human msg' },
        ]),
      } as never,
      turnReactions as never,
      turnState,
    );

    const botAAuth = { ok: true as const, method: 'bot-key' as const, botUserId: botA };
    const botBAuth = { ok: true as const, method: 'bot-key' as const, botUserId: botB };

    // 1. Happy path: creates async_agent_turns row, inherits nextHop = 3 (2 + 1), broadcasts agent.working
    const created = await followupService.createFollowupTurn(botAAuth, {
      channelId: chA,
      threadId: threadA,
      triggerMessageIds: [trigHuman, trigBotHop2],
      absorbedTurnIds: [randomUUID(), randomUUID()],
    });
    expect(created.ok).toBe(true);
    expect(created.history).toHaveLength(1);
    const storedTurn = await prisma.asyncAgentTurn.findUnique({ where: { id: created.turnId } });
    expect(storedTurn).not.toBeNull();
    expect((storedTurn!.context as Record<string, unknown>).nextHop).toBe(3);
    expect(broadcasts.some((b) => b.type === 'agent.working' && b.payload.turnId === created.turnId)).toBe(true);

    // 2. Real TurnUploadAuthGuard accepts POST /api/uploads using the fresh followup turnId!
    const uploadGuard = new TurnUploadAuthGuard(
      prisma as never,
      { verifyBotRequest: vi.fn(async () => botAAuth) } as never,
      channelAccess,
    );
    const fakeReq: Record<string, unknown> = {
      method: 'POST',
      headers: { 'x-bubai-turn': created.turnId },
    };
    const allowed = await uploadGuard.canActivate({
      switchToHttp: () => ({ getRequest: () => fakeReq }),
    } as never);
    expect(allowed).toBe(true);
    expect((fakeReq.bubai as { uploadTurnChannelId?: string }).uploadTurnChannelId).toBe(chA);

    // 3. Negative security tests: cross-bot impersonation, non-member channel, cross-channel trigger, cross-thread trigger
    await expect(
      followupService.createFollowupTurn(botBAuth, {
        botId: botA,
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [trigHuman],
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      followupService.createFollowupTurn(botBAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [trigHuman],
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [trigOtherChannel],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [trigOtherThread],
      }),
    ).rejects.toThrow(BadRequestException);

    // 4. Deleted queued triggers: partial deletion skips deleted msg without poisoning 400;
    //    all-deleted returns skipped=true with turnId=null and 0 DB inserts!
    await prisma.message.update({
      where: { id: trigHuman },
      data: { deletedAt: new Date() },
    });
    const partialRes = await followupService.createFollowupTurn(botAAuth, {
      channelId: chA,
      threadId: threadA,
      triggerMessageIds: [trigHuman, trigBotHop2],
    });
    expect(partialRes.ok).toBe(true);
    expect(partialRes.turnId).not.toBeNull();
    expect(partialRes.activeTriggerMessageIds).toEqual([trigBotHop2]);

    await prisma.message.update({
      where: { id: trigBotHop2 },
      data: { deletedAt: new Date() },
    });
    const allDeletedRes = await followupService.createFollowupTurn(botAAuth, {
      channelId: chA,
      threadId: threadA,
      triggerMessageIds: [trigHuman, trigBotHop2],
    });
    expect(allDeletedRes).toMatchObject({
      ok: true,
      skipped: true,
      reason: 'all_triggers_deleted',
      turnId: null,
      activeTriggerMessageIds: [],
    });
  });

  it('TurnCancelService relays bot.turn.cancel to online bot, settles offline turn immediately, and enforces strict AuthZ & non-running 409', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const orgId = 'org-cancel-1';
    const otherOrgId = 'org-cancel-2';
    const channelId = randomUUID();
    const authorId = 'user-author';
    const otherMemberId = 'user-peer';
    const adminId = 'user-admin';
    const outsiderId = 'user-outsider';
    const botId = 'bot-cancel-1';
    const trigId = randomUUID();
    const asyncTurnOnlineId = randomUUID();
    const asyncTurnOfflineId = randomUUID();
    const completedMsgId = randomUUID();

    await prisma.user.createMany({
      data: [
        { id: adminId, name: 'Admin', email: 'admin@test.local' },
        { id: authorId, name: 'Author', email: 'author@test.local' },
        { id: otherMemberId, name: 'Peer', email: 'peer@test.local' },
        { id: outsiderId, name: 'Outsider', email: 'outsider@test.local' },
      ],
    });
    await prisma.channel.create({
      data: {
        id: channelId,
        name: 'cancel-room',
        kind: 'channel',
        visibility: 'private',
        organizationId: orgId,
        createdByUserId: adminId,
      },
    });
    await prisma.channelMember.createMany({
      data: [
        { id: randomUUID(), channelId, userId: adminId },
        { id: randomUUID(), channelId, userId: authorId },
        { id: randomUUID(), channelId, userId: otherMemberId },
        { id: randomUUID(), channelId, agentId: botId, autoReply: false },
      ],
    });
    await prisma.message.createMany({
      data: [
        { id: trigId, channelId, senderUserId: authorId, content: 'run long job', createdAt: new Date(1_000) },
        {
          id: completedMsgId,
          channelId,
          senderAgentId: botId,
          content: 'already done',
          card: { title: 'Bot', status: 'completed', triggerMessageId: trigId } as never,
          createdAt: new Date(2_000),
        },
      ],
    });

    const makeCtx = (turnId: string) => ({
      threadId: null,
      triggerMessageId: trigId,
      agentRequestId: null,
      attachmentSourceId: trigId,
      botId,
      botName: 'Cancel Bot',
      startedAt: 3_000,
      phase: 'working' as const,
      initialAdapterMeta: null,
      nextHop: 0,
      turnId,
    });

    await prisma.asyncAgentTurn.createMany({
      data: [
        { id: asyncTurnOnlineId, channelId, context: makeCtx(asyncTurnOnlineId) as unknown as Prisma.InputJsonValue },
        { id: asyncTurnOfflineId, channelId, context: makeCtx(asyncTurnOfflineId) as unknown as Prisma.InputJsonValue },
      ],
    });

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (event: { type: string; payload: Record<string, unknown> }) => {
        broadcasts.push(event);
      }),
    };
    const workspaceAccess = {
      isOrgMember: vi.fn(async (uid: string, oid: string) => oid === orgId && uid !== outsiderId),
      getWorkspaceAccess: vi.fn(async (uid: string, oid: string) => ({
        role: oid === orgId && uid === adminId ? 'admin' : 'member',
      })),
    };
    const channelAccess = new ChannelAccessPolicy(
      prisma as never,
      { authRequired: true } as never,
      workspaceAccess as never,
    );
    const turnState = new TurnStateService(
      prisma as never,
      broadcast as never,
      { formatMessageRow: vi.fn((r: MessageRow) => ({ id: r.id, content: r.content, card: r.card })) } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
    );
    const sentCancels: Array<{ agentId: string; payload: Record<string, unknown> }> = [];
    let botOnline = true;
    const gatewayAdapter = {
      removeTurnPermissions: vi.fn(async () => {}),
      sendTurnCancel: vi.fn((agentId: string, payload: Record<string, unknown>) => {
        if (!botOnline) return false;
        sentCancels.push({ agentId, payload });
        return true;
      }),
    };
    const settlement = new TurnSettlementService(
      prisma as never,
      new EventEmitter2(),
      broadcast as never,
      channelAccess,
      {
        formatMessageRow: vi.fn((r: MessageRow) => ({ id: r.id, content: r.content, card: r.card })),
        getReactionsForMessages: vi.fn(async () => new Map()),
      } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      turnState,
      new AgentMentionPolicy(prisma as never),
      gatewayAdapter as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
    );
    const cancelService = new TurnCancelService(
      prisma as never,
      channelAccess,
      workspaceAccess as never,
      turnState,
      settlement,
      gatewayAdapter as never,
    );

    // Negative N5a: peer member (not author, not admin) rejected with 403
    await expect(
      cancelService.cancelBotTurn({ messageId: asyncTurnOnlineId, userId: otherMemberId, orgId }),
    ).rejects.toThrow(ForbiddenException);

    // Negative N5b: outsider / cross-org rejected with 403
    await expect(
      cancelService.cancelBotTurn({ messageId: asyncTurnOnlineId, userId: outsiderId, orgId }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      cancelService.cancelBotTurn({ messageId: asyncTurnOnlineId, userId: authorId, orgId: otherOrgId }),
    ).rejects.toThrow(ForbiddenException);

    // Negative N5c: already-completed turn rejected with 409 Conflict
    await expect(
      cancelService.cancelBotTurn({ messageId: completedMsgId, userId: authorId, orgId }),
    ).rejects.toThrow(ConflictException);

    // Positive 1: trigger author cancels online turn -> relays bot.turn.cancel over WS
    const onlineRes = await cancelService.cancelBotTurn({
      messageId: asyncTurnOnlineId,
      userId: authorId,
      orgId,
      reason: 'stop now',
    });
    expect(onlineRes).toEqual({
      ok: true,
      messageId: asyncTurnOnlineId,
      agentId: botId,
      status: 'cancelling',
      delivered: true,
    });
    expect(sentCancels).toEqual([
      {
        agentId: botId,
        payload: { messageId: asyncTurnOnlineId, reason: 'stop now', requestedBy: authorId },
      },
    ]);

    // Positive 2: workspace admin cancels offline bot's turn -> immediately settled interrupted in DB!
    botOnline = false;
    const offlineRes = await cancelService.cancelBotTurn({
      messageId: asyncTurnOfflineId,
      userId: adminId,
      orgId,
      reason: 'bot offline cleanup',
    });
    expect(offlineRes).toEqual({
      ok: true,
      messageId: asyncTurnOfflineId,
      agentId: botId,
      status: 'interrupted',
      delivered: false,
    });
    expect(await prisma.asyncAgentTurn.findUnique({ where: { id: asyncTurnOfflineId } })).toBeNull();
    const settledMsg = await prisma.message.findUnique({ where: { id: asyncTurnOfflineId } });
    expect(settledMsg).not.toBeNull();
    expect((settledMsg!.card as { status?: string }).status).toBe('interrupted');
  });

  it('R4: actively heartbeating working turn is NOT prematurely evicted when another turn settles', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const orgId = `org-hb-${randomUUID().slice(0, 8)}`;
    const userId = `user-hb-${randomUUID().slice(0, 8)}`;
    const botId = `bot-hb-${randomUUID().slice(0, 8)}`;
    const channelId = randomUUID();
    const threadRootId = randomUUID();
    const trigActiveId = randomUUID();
    const trigSettlingId = randomUUID();
    const activeTurnId = randomUUID();
    const settlingTurnId = randomUUID();

    await prisma.user.create({
      data: { id: userId, name: 'Alice', email: `alice-${userId}@example.com` },
    });
    await prisma.channel.create({
      data: { id: channelId, organizationId: orgId, name: 'hb-ch', kind: 'channel' },
    });
    await prisma.channelMember.create({
      data: { id: randomUUID(), channelId, agentId: botId, autoReply: false },
    });
    await prisma.message.createMany({
      data: [
        { id: threadRootId, channelId, senderUserId: userId, content: 'root', createdAt: new Date(1_000) },
        { id: trigActiveId, channelId, threadId: threadRootId, senderUserId: userId, content: 'run long refactor', createdAt: new Date(2_000) },
        { id: trigSettlingId, channelId, threadId: threadRootId, senderUserId: userId, content: 'quick turn', createdAt: new Date(3_000) },
      ],
    });

    const activeCtx = {
      threadId: threadRootId,
      triggerMessageId: trigActiveId,
      agentRequestId: null,
      attachmentSourceId: trigActiveId,
      botId,
      botName: 'Active Bot',
      startedAt: 2_000,
      lastActivityAt: 5_500,
      phase: 'working' as const,
      initialAdapterMeta: null,
      nextHop: 0,
    };
    const settlingCtx = {
      threadId: threadRootId,
      triggerMessageId: trigSettlingId,
      agentRequestId: null,
      attachmentSourceId: trigSettlingId,
      botId,
      botName: 'Active Bot',
      startedAt: 4_000,
      phase: 'working' as const,
      initialAdapterMeta: null,
      nextHop: 0,
    };

    await prisma.asyncAgentTurn.createMany({
      data: [
        { id: activeTurnId, channelId, context: activeCtx as unknown as Prisma.InputJsonValue },
        { id: settlingTurnId, channelId, context: settlingCtx as unknown as Prisma.InputJsonValue },
      ],
    });

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (event: { type: string; payload: Record<string, unknown> }) => {
        broadcasts.push(event);
      }),
    };
    const turnState = new TurnStateService(
      prisma as never,
      broadcast as never,
      { formatMessageRow: vi.fn((r: MessageRow) => ({ id: r.id, content: r.content, card: r.card })) } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
    );
    turnState.setActiveTurn(activeTurnId, { ...activeCtx, turnId: activeTurnId, channelId });
    turnState.setActiveTurn(settlingTurnId, { ...settlingCtx, turnId: settlingTurnId, channelId });

    const settlement = new TurnSettlementService(
      prisma as never,
      new EventEmitter2(),
      broadcast as never,
      { isBotChannelMember: vi.fn(async () => true) } as never,
      {
        formatMessageRow: vi.fn((r: MessageRow) => ({ id: r.id, content: r.content, card: r.card })),
        getReactionsForMessages: vi.fn(async () => new Map()),
      } as never,
      { settleTurnReaction: vi.fn(async () => {}) } as never,
      turnState,
      new AgentMentionPolicy(prisma as never),
      { removeTurnPermissions: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
    );

    // Settling turn completes while earlier turn is actively heartbeating (lastActivityAt 5500 > 4000): active turn NOT evicted!
    await settlement.completeActiveWorkingTurn(
      turnState.getActiveTurn(settlingTurnId)!,
      { content: 'quick done', status: 'completed' },
      { requireChannelMembership: true },
    );
    expect(turnState.getActiveTurn(activeTurnId)).toBeDefined();
    expect(await prisma.asyncAgentTurn.findUnique({ where: { id: activeTurnId } })).not.toBeNull();
    expect(broadcasts.some((b) => b.type === 'agent.idle' && b.payload.turnId === activeTurnId)).toBe(false);

    // Active turn completes cleanly afterwards
    const activeRes = await settlement.completeActiveWorkingTurn(
      turnState.getActiveTurn(activeTurnId)!,
      { content: 'Host refactor done', status: 'completed' },
      { requireChannelMembership: true },
    );
    expect(activeRes.settled).toBe(true);
    expect(turnState.getActiveTurn(activeTurnId)).toBeUndefined();
    expect(await prisma.asyncAgentTurn.findUnique({ where: { id: activeTurnId } })).toBeNull();
  });

  it('N2+N3: steer absorption defers ✅ until host settles, repositions host placeholder below steered message, clears unconsumed/disconnected eyes, and blocks cross-bot/cross-channel spoofing', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const channelA = randomUUID();
    const channelB = randomUUID();
    const threadRootA = randomUUID();
    const threadRootOther = randomUUID();
    const trigHostId = randomUUID();
    const trigSteerConsumedId = randomUUID();
    const trigSteerUnconsumedId = randomUUID();
    const trigForeignChannelId = randomUUID();
    const trigOtherThreadId = randomUUID();
    const trigDeletedId = randomUUID();
    const hostPlaceholderId = randomUUID();
    const steerPlaceholder1Id = randomUUID();
    const steerPlaceholder2Id = randomUUID();
    const attackerPlaceholderId = randomUUID();
    const botA = 'bot-steer-owner';
    const botAttacker = 'bot-steer-attacker';

    await prisma.channel.createMany({
      data: [
        { id: channelA, name: 'steer-a', kind: 'channel', visibility: 'public', replyMode: 'follow_source' },
        { id: channelB, name: 'steer-b', kind: 'channel', visibility: 'public', replyMode: 'follow_source' },
      ],
    });
    await prisma.channelMember.createMany({
      data: [
        { id: randomUUID(), channelId: channelA, agentId: botA, autoReply: false },
        { id: randomUUID(), channelId: channelA, agentId: botAttacker, autoReply: false },
        { id: randomUUID(), channelId: channelB, agentId: botA, autoReply: false },
      ],
    });
    const baseMs = Date.now() - 60_000;
    await prisma.message.createMany({
      data: [
        { id: threadRootA, channelId: channelA, content: 'root A', createdAt: new Date(baseMs) },
        { id: threadRootOther, channelId: channelA, content: 'root other', createdAt: new Date(baseMs + 500) },
        { id: trigHostId, channelId: channelA, threadId: threadRootA, content: '可以上线了', createdAt: new Date(baseMs + 1_000) },
        {
          id: hostPlaceholderId,
          channelId: channelA,
          threadId: threadRootA,
          senderAgentId: botA,
          content: '',
          createdAt: new Date(baseMs + 1_100),
          card: { title: 'Bot A', status: 'running', triggerMessageId: trigHostId, startedAt: baseMs + 1_100 } as unknown as Prisma.InputJsonValue,
        },
        { id: trigSteerConsumedId, channelId: channelA, threadId: threadRootA, content: '这里提到的问题修复一下', createdAt: new Date(baseMs + 30_000) },
        { id: trigSteerUnconsumedId, channelId: channelA, threadId: threadRootA, content: '竞态未消费消息', createdAt: new Date(baseMs + 31_000) },
        {
          id: steerPlaceholder1Id,
          channelId: channelA,
          threadId: threadRootA,
          senderAgentId: botA,
          content: '',
          createdAt: new Date(baseMs + 30_100),
          card: { title: 'Bot A', status: 'running', triggerMessageId: trigSteerConsumedId, startedAt: baseMs + 30_100 } as unknown as Prisma.InputJsonValue,
        },
        {
          id: steerPlaceholder2Id,
          channelId: channelA,
          threadId: threadRootA,
          senderAgentId: botA,
          content: '',
          createdAt: new Date(baseMs + 31_100),
          card: { title: 'Bot A', status: 'running', triggerMessageId: trigSteerUnconsumedId, startedAt: baseMs + 31_100 } as unknown as Prisma.InputJsonValue,
        },
        {
          id: attackerPlaceholderId,
          channelId: channelA,
          threadId: threadRootA,
          senderAgentId: botAttacker,
          content: '',
          createdAt: new Date(baseMs + 32_000),
          card: { title: 'Attacker', status: 'running', triggerMessageId: trigSteerConsumedId, startedAt: baseMs + 32_000 } as unknown as Prisma.InputJsonValue,
        },
        { id: trigForeignChannelId, channelId: channelB, content: 'foreign channel msg', createdAt: new Date(baseMs + 35_000) },
        { id: trigOtherThreadId, channelId: channelA, threadId: threadRootOther, content: 'other thread msg', createdAt: new Date(baseMs + 36_000) },
        { id: trigDeletedId, channelId: channelA, threadId: threadRootA, content: 'deleted msg', createdAt: new Date(baseMs + 37_000), deletedAt: new Date(baseMs + 38_000) },
      ],
    });

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (ev: { type: string; payload: Record<string, unknown> }) => { broadcasts.push(ev); }),
    };
    const settledReactions: Array<{ messageId?: string | null; botId: string; status: string; useAsyncPush: boolean }> = [];
    const turnReactions = {
      settleTurnReaction: vi.fn(async (p: { messageId?: string | null; botId: string; status: string; useAsyncPush: boolean }) => {
        settledReactions.push(p);
      }),
    };
    const steeredTracker = new SteeredTurnTrackerService(prisma as never, turnReactions as never);
    const turnState = new TurnStateService(
      prisma as never,
      broadcast as never,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: MessageRow) => r } as never,
      turnReactions as never,
      steeredTracker,
    );
    const channelAccess = new ChannelAccessPolicy(
      prisma as never,
      { authRequired: true } as never,
      { isOrgMember: vi.fn(async () => true) } as never,
    );
    const settlement = new TurnSettlementService(
      prisma as never,
      new EventEmitter2(),
      broadcast as never,
      channelAccess,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: MessageRow) => ({ id: r.id, content: r.content, createdAt: r.createdAt.getTime(), card: r.card }) } as never,
      turnReactions as never,
      turnState,
      new AgentMentionPolicy({ maxAgentMentionHops: 50 } as never),
      { removeTurnPermissions: vi.fn(async () => {}) } as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
      undefined,
      undefined,
      steeredTracker,
    );

    const loadMsg = async (id: string) => (await prisma.message.findUnique({ where: { id } })) as unknown as MessageRow;

    // 1. Absorb steerPlaceholder1 & steerPlaceholder2 into live hostPlaceholderId -> ZERO premature ✅ (eyes kept!)
    await settlement.settleBotTurn(
      await loadMsg(steerPlaceholder1Id),
      { content: NO_REPLY_SENTINEL, status: 'completed', adapterMeta: { absorbedByTurnId: hostPlaceholderId, absorbMode: 'steer' } },
      { requireChannelMembership: true },
    );
    await settlement.settleBotTurn(
      await loadMsg(steerPlaceholder2Id),
      { content: NO_REPLY_SENTINEL, status: 'completed', adapterMeta: { absorbedByTurnId: hostPlaceholderId, absorbMode: 'steer' } },
      { requireChannelMembership: true },
    );
    expect(settledReactions).toHaveLength(0);

    // 2. Anti-spoofing: botAttacker trying to bind its absorbed turn onto botA's hostPlaceholderId is REJECTED (clears own eyes via disconnected)
    await settlement.settleBotTurn(
      await loadMsg(attackerPlaceholderId),
      { content: NO_REPLY_SENTINEL, status: 'completed', adapterMeta: { absorbedByTurnId: hostPlaceholderId, absorbMode: 'steer' } },
      { requireChannelMembership: true },
    );
    expect(settledReactions).toEqual([
      expect.objectContaining({ messageId: trigSteerConsumedId, botId: botAttacker, status: 'disconnected' }),
    ]);
    settledReactions.length = 0;

    // 3. Host settles with consumed + unconsumed + spoofed foreign/other-thread/deleted IDs
    const hostSettled = await settlement.settleBotTurn(
      await loadMsg(hostPlaceholderId),
      {
        content: '上线完成，并已一并回复你注入的问题！',
        status: 'completed',
        adapterMeta: {
          steeredTriggerMessageIds: [trigSteerConsumedId, trigForeignChannelId, trigOtherThreadId, trigDeletedId],
          unconsumedSteerTriggerMessageIds: [trigSteerUnconsumedId],
        },
      },
      { requireChannelMembership: true },
    );
    expect(hostSettled).toBeTruthy();

    // Host placeholder createdAt MUST advance strictly AFTER trigSteerConsumedId while preserving card.startedAt!
    const hostAfter = await prisma.message.findUnique({ where: { id: hostPlaceholderId } });
    expect(hostAfter!.createdAt.getTime()).toBeGreaterThan(baseMs + 30_000);
    expect((hostAfter!.card as { startedAt?: number }).startedAt).toBe(baseMs + 1_100);

    // Reactions: host + consumed steer get `completed` (✅), unconsumed steer gets `disconnected` (clears 👀 without ✅), foreign/other-thread/deleted get ZERO mutations!
    expect(settledReactions).toEqual([
      expect.objectContaining({ messageId: trigHostId, botId: botA, status: 'completed' }),
      expect.objectContaining({ messageId: trigSteerConsumedId, botId: botA, status: 'completed' }),
      expect.objectContaining({ messageId: trigSteerUnconsumedId, botId: botA, status: 'disconnected' }),
    ]);

    // 4. BotMessagesService.postMessage settling a steered placeholder ALSO repositions createdAt & settles steered reactions
    const hostPostId = randomUUID();
    const steerPostTrigId = randomUUID();
    const steerPostTurnId = randomUUID();
    await prisma.message.createMany({
      data: [
        {
          id: hostPostId, channelId: channelA, threadId: threadRootA, senderAgentId: botA, content: '',
          createdAt: new Date(baseMs + 40_000),
          card: { title: 'Bot A', status: 'running', triggerMessageId: trigHostId, startedAt: baseMs + 40_000 } as unknown as Prisma.InputJsonValue,
        },
        { id: steerPostTrigId, channelId: channelA, threadId: threadRootA, content: 'via postMessage steer', createdAt: new Date(baseMs + 45_000) },
        {
          id: steerPostTurnId, channelId: channelA, threadId: threadRootA, senderAgentId: botA, content: '',
          createdAt: new Date(baseMs + 45_100),
          card: { title: 'Bot A', status: 'running', triggerMessageId: steerPostTrigId, startedAt: baseMs + 45_100 } as unknown as Prisma.InputJsonValue,
        },
      ],
    });
    settledReactions.length = 0;
    await settlement.settleBotTurn(
      await loadMsg(steerPostTurnId),
      { content: NO_REPLY_SENTINEL, status: 'completed', adapterMeta: { absorbedByTurnId: hostPostId, absorbMode: 'steer' } },
      { requireChannelMembership: true },
    );
    expect(settledReactions).toHaveLength(0);

    const botMessages = new BotMessagesService(
      prisma as never,
      { publicUrl: 'http://localhost:3000', port: 3000 } as never,
      new EventEmitter2(),
      broadcast as never,
      channelAccess,
      { getReactionsForMessages: async () => new Map(), formatMessageRow: (r: MessageRow) => ({ id: r.id, content: r.content, createdAt: r.createdAt.getTime(), card: r.card }) } as never,
      { listAgents: vi.fn(async () => [{ id: botA, externalId: botA, name: 'Bot A', defaultName: 'Bot A' }]), gateway: { removeTurnPermissions: vi.fn(async () => {}) } } as never,
      { isEnabled: () => false } as never,
      new AgentMentionPolicy({ maxAgentMentionHops: 50 } as never),
      turnReactions as never,
      { settleRunInTransaction: vi.fn(async () => null), emitUpdated: vi.fn(async () => {}) } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      steeredTracker,
    );
    const posted = await botMessages.postMessage(
      { method: 'bot-key', botUserId: botA } as never,
      { channelId: channelA, threadId: threadRootA, messageId: hostPostId, content: 'Settled via postMessage' },
    );
    expect(posted.status).toBe(200);
    const hostPostAfter = await prisma.message.findUnique({ where: { id: hostPostId } });
    expect(hostPostAfter!.createdAt.getTime()).toBeGreaterThan(baseMs + 45_000);
    expect(settledReactions).toEqual([
      expect.objectContaining({ messageId: trigHostId, botId: botA, status: 'completed' }),
      expect.objectContaining({ messageId: steerPostTrigId, botId: botA, status: 'completed' }),
    ]);

    // 5. Disconnecting an async_push host clears tracked steered trigger eyes via disconnected (no leaked 👀, no premature ✅)
    const asyncHostId = randomUUID();
    const asyncSteerId = randomUUID();
    const asyncSteerTrigId = randomUUID();
    await prisma.message.create({
      data: { id: asyncSteerTrigId, channelId: channelA, threadId: threadRootA, content: 'async steer msg', createdAt: new Date(baseMs + 50_000) },
    });
    const asyncHostCtx = {
      threadId: threadRootA, triggerMessageId: trigHostId, agentRequestId: null, attachmentSourceId: trigHostId,
      botId: botA, botName: 'Bot A', startedAt: baseMs + 48_000, phase: 'working' as const, initialAdapterMeta: null, nextHop: 0,
    };
    const asyncSteerCtx = { ...asyncHostCtx, triggerMessageId: asyncSteerTrigId, attachmentSourceId: asyncSteerTrigId, startedAt: baseMs + 50_100 };
    await prisma.asyncAgentTurn.createMany({
      data: [
        { id: asyncHostId, channelId: channelA, context: asyncHostCtx as unknown as Prisma.InputJsonValue },
        { id: asyncSteerId, channelId: channelA, context: asyncSteerCtx as unknown as Prisma.InputJsonValue },
      ],
    });
    turnState.setActiveTurn(asyncHostId, { ...asyncHostCtx, turnId: asyncHostId, channelId: channelA });
    turnState.setActiveTurn(asyncSteerId, { ...asyncSteerCtx, turnId: asyncSteerId, channelId: channelA });
    settledReactions.length = 0;

    await settlement.completeActiveWorkingTurn(
      turnState.getActiveTurn(asyncSteerId)!,
      { content: NO_REPLY_SENTINEL, status: 'completed', adapterMeta: { absorbedByTurnId: asyncHostId, absorbMode: 'steer' } },
      { requireChannelMembership: true },
    );
    expect(settledReactions).toHaveLength(0);

    await turnState.clearWorkingTurnsForAgents([botA]);
    expect(settledReactions).toEqual([
      expect.objectContaining({ messageId: trigHostId, botId: botA, status: 'disconnected' }),
      expect.objectContaining({ messageId: asyncSteerTrigId, botId: botA, status: 'disconnected' }),
    ]);
  });

  it('BotTurnFollowupService accepts absorbed synthetic schedule triggerMessageIds (preserving silent mode when all-silent, visible when mixed with human msg) and rejects forged/cross-channel/cross-thread/cross-bot/non-schedule UUIDs', async () => {
    const db = await openTempDb();
    const { prisma } = db;
    const chA = randomUUID();
    const chB = randomUUID();
    const threadA = randomUUID();
    const threadOther = randomUUID();
    const botA = 'bot-sched-a';
    const botB = 'bot-sched-b';

    const schedTriggerSilent = randomUUID();
    const schedTurnSilent = randomUUID();
    const schedTriggerNonSilent = randomUUID();
    const schedTurnNonSilent = randomUUID();
    const schedTriggerOtherChannel = randomUUID();
    const schedTurnOtherChannel = randomUUID();
    const schedTriggerOtherThread = randomUUID();
    const schedTurnOtherThread = randomUUID();
    const schedTriggerOtherBot = randomUUID();
    const schedTurnOtherBot = randomUUID();
    const nonSchedMissingTrigger = randomUUID();
    const nonSchedTurn = randomUUID();
    const humanMsgId = randomUUID();

    await prisma.channel.createMany({
      data: [
        { id: chA, name: 'sched-room-a', kind: 'channel', visibility: 'private', replyMode: 'follow_source' },
        { id: chB, name: 'sched-room-b', kind: 'channel', visibility: 'private', replyMode: 'follow_source' },
      ],
    });
    await prisma.channelMember.createMany({
      data: [
        { id: randomUUID(), channelId: chA, agentId: botA, autoReply: false },
        { id: randomUUID(), channelId: chB, agentId: botA, autoReply: false },
      ],
    });
    await prisma.message.createMany({
      data: [
        { id: threadA, channelId: chA, content: 'thread A root', createdAt: new Date(1_000) },
        { id: threadOther, channelId: chA, content: 'thread Other root', createdAt: new Date(1_100) },
        { id: humanMsgId, channelId: chA, threadId: threadA, content: 'human msg during busy schedule', createdAt: new Date(2_500) },
      ],
    });

    const mkSchedCtx = (opts: {
      threadId: string | null;
      triggerMessageId: string;
      botId: string;
      scheduleId: string;
      silent: boolean;
      startedAt: number;
    }) => ({
      threadId: opts.threadId,
      triggerMessageId: opts.triggerMessageId,
      agentRequestId: null,
      botId: opts.botId,
      botName: opts.botId,
      startedAt: opts.startedAt,
      phase: 'connecting',
      initialAdapterMeta: {
        scheduleId: opts.scheduleId,
        scheduleRun: 1,
        scheduleRunId: randomUUID(),
        ...(opts.silent ? { silent: true } : {}),
      },
      nextHop: 0,
      ...(opts.silent ? { silent: true } : {}),
    });

    await prisma.asyncAgentTurn.createMany({
      data: [
        {
          id: schedTurnSilent,
          channelId: chA,
          settledSilently: true,
          context: mkSchedCtx({
            threadId: threadA,
            triggerMessageId: schedTriggerSilent,
            botId: botA,
            scheduleId: randomUUID(),
            silent: true,
            startedAt: 2_000,
          }) as unknown as Prisma.InputJsonValue,
        },
        {
          id: schedTurnNonSilent,
          channelId: chA,
          settledSilently: true,
          context: mkSchedCtx({
            threadId: threadA,
            triggerMessageId: schedTriggerNonSilent,
            botId: botA,
            scheduleId: randomUUID(),
            silent: false,
            startedAt: 2_100,
          }) as unknown as Prisma.InputJsonValue,
        },
        {
          id: schedTurnOtherChannel,
          channelId: chB,
          settledSilently: true,
          context: mkSchedCtx({
            threadId: null,
            triggerMessageId: schedTriggerOtherChannel,
            botId: botA,
            scheduleId: randomUUID(),
            silent: true,
            startedAt: 2_200,
          }) as unknown as Prisma.InputJsonValue,
        },
        {
          id: schedTurnOtherThread,
          channelId: chA,
          settledSilently: true,
          context: mkSchedCtx({
            threadId: threadOther,
            triggerMessageId: schedTriggerOtherThread,
            botId: botA,
            scheduleId: randomUUID(),
            silent: true,
            startedAt: 2_300,
          }) as unknown as Prisma.InputJsonValue,
        },
        {
          id: schedTurnOtherBot,
          channelId: chA,
          settledSilently: true,
          context: mkSchedCtx({
            threadId: threadA,
            triggerMessageId: schedTriggerOtherBot,
            botId: botB,
            scheduleId: randomUUID(),
            silent: true,
            startedAt: 2_400,
          }) as unknown as Prisma.InputJsonValue,
        },
        {
          id: nonSchedTurn,
          channelId: chA,
          settledSilently: true,
          context: {
            threadId: threadA,
            triggerMessageId: nonSchedMissingTrigger,
            agentRequestId: null,
            botId: botA,
            botName: botA,
            startedAt: 2_450,
            phase: 'connecting',
            initialAdapterMeta: null,
            nextHop: 0,
          } as unknown as Prisma.InputJsonValue,
        },
      ],
    });

    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (ev: { type: string; payload: Record<string, unknown> }) => {
        broadcasts.push(ev);
      }),
    };
    const channelAccess = new ChannelAccessPolicy(
      prisma as never,
      { authRequired: true } as never,
      { isOrgMember: vi.fn(async () => true) } as never,
    );
    const turnState = new TurnStateService(prisma as never, broadcast as never, {} as never, {} as never);
    const turnReactions = { markTurnWorking: vi.fn(async () => {}) };
    const followupService = new BotTurnFollowupService(
      prisma as never,
      broadcast as never,
      channelAccess,
      {
        listAgents: vi.fn(async () => [
          { id: botA, externalId: botA, name: 'Bot A', cliId: 'antigravity', adapterType: 'gateway' },
        ]),
      } as never,
      new AgentMentionPolicy({ maxAgentMentionHops: 50 } as never),
      { buildHistoryForTurn: vi.fn(async () => [{ id: threadA, sender: 'u', role: 'human', content: 'root' }]) } as never,
      turnReactions as never,
      turnState,
    );
    const botAAuth = { ok: true as const, method: 'bot-key' as const, botUserId: botA };

    // 1. All-silent schedule coalesced follow-up succeeds, preserves silent=true, emits 0 agent.working & 0 reactions!
    const silentFollowup = await followupService.createFollowupTurn(botAAuth, {
      channelId: chA,
      threadId: threadA,
      triggerMessageIds: [schedTriggerSilent],
      absorbedTurnIds: [schedTurnSilent],
    });
    expect(silentFollowup.ok).toBe(true);
    expect(silentFollowup.turnId).toBeTruthy();
    expect(silentFollowup.activeTriggerMessageIds).toEqual([schedTriggerSilent]);
    const silentRow = await prisma.asyncAgentTurn.findUnique({ where: { id: silentFollowup.turnId! } });
    expect((silentRow!.context as Record<string, unknown>).silent).toBe(true);
    expect(((silentRow!.context as Record<string, unknown>).initialAdapterMeta as Record<string, unknown>).silent).toBe(true);
    expect(broadcasts.filter((b) => b.type === 'agent.working')).toHaveLength(0);
    expect(turnReactions.markTurnWorking).not.toHaveBeenCalled();

    // 2. Mixed batch (silent schedule + real human message) stays VISIBLE (non-silent), broadcasts agent.working, keeps both IDs!
    const mixedFollowup = await followupService.createFollowupTurn(botAAuth, {
      channelId: chA,
      threadId: threadA,
      triggerMessageIds: [schedTriggerSilent, humanMsgId],
      absorbedTurnIds: [schedTurnSilent, randomUUID()],
    });
    expect(mixedFollowup.ok).toBe(true);
    expect(mixedFollowup.activeTriggerMessageIds).toEqual([schedTriggerSilent, humanMsgId]);
    const mixedRow = await prisma.asyncAgentTurn.findUnique({ where: { id: mixedFollowup.turnId! } });
    expect((mixedRow!.context as Record<string, unknown>).silent).toBeUndefined();
    expect(broadcasts.some((b) => b.type === 'agent.working' && b.payload.turnId === mixedFollowup.turnId)).toBe(true);
    expect(turnReactions.markTurnWorking).toHaveBeenCalledWith(expect.objectContaining({ messageId: humanMsgId }));

    // 3. Non-silent schedule coalesced follow-up broadcasts agent.working and is NOT marked silent
    const loudSchedFollowup = await followupService.createFollowupTurn(botAAuth, {
      channelId: chA,
      threadId: threadA,
      triggerMessageIds: [schedTriggerNonSilent],
      absorbedTurnIds: [schedTurnNonSilent],
    });
    const loudRow = await prisma.asyncAgentTurn.findUnique({ where: { id: loudSchedFollowup.turnId! } });
    expect((loudRow!.context as Record<string, unknown>).silent).toBeUndefined();
    expect(broadcasts.some((b) => b.type === 'agent.working' && b.payload.turnId === loudSchedFollowup.turnId)).toBe(true);

    // 4. Security counterexamples: forged random UUID, cross-channel schedule, cross-thread schedule, cross-bot schedule, non-schedule turn MUST ALL 400!
    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [randomUUID()],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [schedTriggerOtherChannel],
        absorbedTurnIds: [schedTurnOtherChannel],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [schedTriggerOtherThread],
        absorbedTurnIds: [schedTurnOtherThread],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [schedTriggerOtherBot],
        absorbedTurnIds: [schedTurnOtherBot],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      followupService.createFollowupTurn(botAAuth, {
        channelId: chA,
        threadId: threadA,
        triggerMessageIds: [nonSchedMissingTrigger],
        absorbedTurnIds: [nonSchedTurn],
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
