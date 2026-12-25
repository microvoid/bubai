import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase, Prisma } from '@bubai/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { ChannelsService } from '../../channels/services/channels.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { MentionRelayGuardService } from './mention-relay-guard.service.js';
import { SmartGateService } from './smart-gate.service.js';
import { TurnDispatchService } from './turn-dispatch.service.js';
import { TurnRetryService } from './turn-retry.service.js';
import { TurnStateService } from './turn-state.service.js';

function makeAgent(id: string, name: string, orgId: string): ResolvedAgent {
  return {
    id,
    name,
    defaultName: name,
    adapterType: 'gateway',
    capabilities: [],
    archived: false,
    online: true,
    organizationId: orgId,
    ownerUserId: null,
    externalId: id,
    description: null,
    systemPrompt: null,
    avatarUrl: null,
    cliId: 'codex-app',
    workingDir: null,
    webhookUrl: null,
    webhookSecret: null,
    lastSeenAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('Mention relay checkpoint, per-channel limit, loop guard, and continue-relay (real PGlite)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupFixture() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-mention-relay-db-'));
    const db = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    cleanups.push(async () => {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const orgId = 'org-relay-1';
    const otherOrgId = 'org-relay-other';
    const ownerId = 'u-owner-relay';
    const orgNonMemberId = 'u-org-non-member';
    const outsiderId = 'u-outsider-relay';

    await db.prisma.organization.createMany({
      data: [
        { id: orgId, name: 'Relay Org', slug: 'relay-org', createdAt: new Date() },
        { id: otherOrgId, name: 'Other Org', slug: 'other-org', createdAt: new Date() },
      ],
    });
    await db.prisma.user.createMany({
      data: [
        { id: ownerId, name: 'Owner', email: 'owner@relay.test', kind: 'HUMAN' },
        { id: orgNonMemberId, name: 'Org Lurker', email: 'lurker@relay.test', kind: 'HUMAN' },
        { id: outsiderId, name: 'Outsider', email: 'outsider@relay.test', kind: 'HUMAN' },
      ],
    });
    await db.prisma.member.createMany({
      data: [
        { id: 'mem-1', organizationId: orgId, userId: ownerId, role: 'owner', createdAt: new Date() },
        { id: 'mem-1b', organizationId: orgId, userId: orgNonMemberId, role: 'member', createdAt: new Date() },
        { id: 'mem-2', organizationId: otherOrgId, userId: outsiderId, role: 'member', createdAt: new Date() },
      ],
    });

    const channel = (await db.prisma.channel.create({
      data: {
        name: 'relay-room',
        visibility: 'private',
        kind: 'channel',
        organizationId: orgId,
        createdByUserId: ownerId,
      },
    })) as unknown as ChannelRow;

    const botA = makeAgent('bot-dev', 'shuihu-game-dev', orgId);
    const botB = makeAgent('bot-win', 'Astra 6.3 中 win', orgId);
    await db.prisma.channelMember.createMany({
      data: [
        { channelId: channel.id, userId: ownerId },
        { channelId: channel.id, agentId: botA.id },
        { channelId: channel.id, agentId: botB.id },
      ],
    });

    const config = new AppConfigService({} as NodeJS.ProcessEnv);
    const events = new EventEmitter2();
    const broadcastEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const broadcast = {
      broadcastChannel: vi.fn(async (evt: { type: string; payload: Record<string, unknown> }) => {
        broadcastEvents.push(evt);
      }),
      invalidateChannel: vi.fn(),
    };
    const channelAccess = new ChannelAccessPolicy(
      db.prisma,
      config,
      {
        isOrgMember: vi.fn(
          async (uid: string, oid: string) =>
            (uid === ownerId || uid === orgNonMemberId) && oid === orgId,
        ),
      } as never,
    );
    const channelMapper = new ChannelMapper(config);
    const messageMapper = new MessageMapper({} as never);
    messageMapper.getReactionsForMessages = vi.fn(async () => new Map());

    const dispatchedTurns: Array<{ agentId: string; turnId: string; triggerMessageId: string }> = [];
    const dispatcher = {
      listAgents: vi.fn(async () => [botA, botB]),
      syncBotmuxAgents: vi.fn(async () => {}),
      findMentionedAgents: vi.fn((content: string, agents: ResolvedAgent[]) =>
        agents.filter((agent) => content.includes(`@${agent.name}`)),
      ),
      dispatchTurn: vi.fn(async (req: { agent: ResolvedAgent; turnId: string; triggerMessage: { id: string } }) => {
        dispatchedTurns.push({
          agentId: req.agent.id,
          turnId: req.turnId,
          triggerMessageId: req.triggerMessage.id,
        });
        return { ok: true, adapterType: 'gateway' };
      }),
      getSessions: vi.fn(async () => []),
    };
    const mentionPolicy = new AgentMentionPolicy(config);
    const turnState = new TurnStateService(db.prisma, broadcast as never, messageMapper, { settleTurnReaction: vi.fn(async () => {}) } as never);
    const mentionRelayGuard = new MentionRelayGuardService(db.prisma, broadcast as never, messageMapper, mentionPolicy);
    const smartGate = new SmartGateService(db.prisma, config, messageMapper, events);
    const contextBuilder = {
      buildContext: vi.fn(async (p: { saved: MessageRow }) => ({
        senderId: p.saved.senderAgentId ?? p.saved.senderUserId ?? ownerId,
        senderName: p.saved.senderAgentId === botA.id ? botA.name : botB.name,
        request: p.saved,
        triggerAttachments: [],
        attachmentSourceId: null,
        attachmentNote: '',
        historyMessages: [],
      })),
    };
    const turnDispatch = new TurnDispatchService(
      db.prisma,
      config,
      events,
      broadcast as never,
      channelAccess,
      channelMapper,
      messageMapper,
      dispatcher as never,
      { isEnabled: () => false } as never,
      mentionPolicy,
      contextBuilder as never,
      { markTurnWorking: vi.fn(async () => {}) } as never,
      turnState,
      { completeActiveWorkingTurn: vi.fn(async () => {}) } as never,
      smartGate,
      undefined,
      undefined,
      mentionRelayGuard,
    );
    const turnRetry = new TurnRetryService(
      db.prisma,
      config,
      broadcast as never,
      channelAccess,
      channelMapper,
      messageMapper,
      dispatcher as never,
      { isEnabled: () => false } as never,
      mentionPolicy,
      contextBuilder as never,
      turnDispatch,
    );
    const channelsService = new ChannelsService(
      db.prisma,
      {} as never,
      {} as never,
      {} as never,
      channelAccess,
      channelMapper,
      {} as never,
      broadcast as never,
      events,
    );

    return {
      db,
      orgId,
      otherOrgId,
      ownerId,
      orgNonMemberId,
      outsiderId,
      channel,
      botA,
      botB,
      broadcastEvents,
      dispatchedTurns,
      contextBuilder,
      dispatcher,
      turnDispatch,
      turnRetry,
      channelsService,
      mentionPolicy,
    };
  }

  it('persists per-channel maxAgentMentionHops, rejects out-of-range values, pauses on limit with zero false positives, and atomically resumes on concurrent continue-relay', async () => {
    const f = await setupFixture();

    // Validation anti-examples
    await expect(
      f.channelsService.updateSettings(f.channel.id, f.channel, { maxAgentMentionHops: -1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      f.channelsService.updateSettings(f.channel.id, f.channel, { maxAgentMentionHops: 201 }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Configure per-channel limit to 2
    const updatedRes = await f.channelsService.updateSettings(f.channel.id, f.channel, {
      maxAgentMentionHops: 2,
    });
    expect(updatedRes.channel.maxAgentMentionHops).toBe(2);
    const ch = (await f.db.prisma.channel.findUnique({ where: { id: f.channel.id } })) as unknown as ChannelRow;
    expect(ch.maxAgentMentionHops).toBe(2);

    // Anti-example: Bot at hop=2 with NO @mention must NOT be marked paused
    const plainMsg = (await f.db.prisma.message.create({
      data: {
        channelId: ch.id,
        senderAgentId: f.botA.id,
        content: 'Batch summary completed for human review.',
        adapterMeta: { agentMentionHop: 2 } as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;
    await f.turnDispatch.dispatchAgentTurnsForMessage({ channelRow: ch, saved: plainMsg });
    const plainReloaded = await f.db.prisma.message.findUnique({ where: { id: plainMsg.id } });
    expect((plainReloaded?.adapterMeta as Record<string, unknown> | null)?.mentionHopPause).toBeUndefined();
    expect(f.dispatchedTurns).toHaveLength(0);

    // Bot at hop=2 WITH @Astra 6.3 中 win -> pauses and writes mentionHopPause + broadcasts message.updated
    const pausedMsg = (await f.db.prisma.message.create({
      data: {
        channelId: ch.id,
        senderAgentId: f.botA.id,
        content: '@Astra 6.3 中 win please collect batch 3 evidence',
        adapterMeta: { agentMentionHop: 2 } as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;
    await f.turnDispatch.dispatchAgentTurnsForMessage({ channelRow: ch, saved: pausedMsg });
    expect(f.dispatchedTurns).toHaveLength(0);

    const pausedReloaded = await f.db.prisma.message.findUnique({ where: { id: pausedMsg.id } });
    const pauseMeta = f.mentionPolicy.getMentionHopPause(
      pausedReloaded?.adapterMeta as Record<string, unknown> | null,
    );
    expect(pauseMeta).toMatchObject({
      status: 'paused',
      reason: 'hop_limit',
      limit: 2,
      hop: 2,
      blockedTargets: [{ id: f.botB.id, name: f.botB.name }],
    });
    expect(f.broadcastEvents.some((e) => e.type === 'message.updated')).toBe(true);

    // Security anti-examples: outsider / cross-org cannot continue relay; invalid ID -> 404; unpaused msg -> 400
    await expect(
      f.turnRetry.continueMentionRelay({ messageId: pausedMsg.id, userId: f.outsiderId, orgId: f.otherOrgId }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      f.turnRetry.continueMentionRelay({ messageId: 'not-a-uuid', userId: f.ownerId, orgId: f.orgId }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      f.turnRetry.continueMentionRelay({ messageId: plainMsg.id, userId: f.ownerId, orgId: f.orgId }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Concurrent double-click continue-relay: atomically dispatches ONCE with hop reset to 0
    const [r1, r2] = await Promise.all([
      f.turnRetry.continueMentionRelay({ messageId: pausedMsg.id, userId: f.ownerId, orgId: f.orgId }),
      f.turnRetry.continueMentionRelay({ messageId: pausedMsg.id, userId: f.ownerId, orgId: f.orgId }),
    ]);
    expect([r1.alreadyResumed, r2.alreadyResumed].sort()).toEqual([false, true]);
    expect(f.dispatchedTurns).toHaveLength(1);
    expect(f.dispatchedTurns[0].agentId).toBe(f.botB.id);

    // Verify resumed target message starts with hop = 0 (fresh full budget!)
    const resumedTurnRow = await f.db.prisma.message.findUnique({
      where: { id: f.dispatchedTurns[0].turnId },
    });
    expect(f.mentionPolicy.getAgentMentionHop(resumedTurnRow?.adapterMeta as Record<string, unknown> | null)).toBe(0);

    // Verify original message now has status === 'resumed'
    const resumedOriginal = await f.db.prisma.message.findUnique({ where: { id: pausedMsg.id } });
    expect(
      f.mentionPolicy.getMentionHopPause(resumedOriginal?.adapterMeta as Record<string, unknown> | null)?.status,
    ).toBe('resumed');
  });

  it('pauses strict repetitive A <-> B echo loop with reason=loop_detected even under default 50-round budget, while distinct multi-batch collaboration passes', async () => {
    const f = await setupFixture();
    const ch = f.channel; // default null -> 50 rounds
    const baseTime = Date.now() - 30_000;

    // Seed an echo loop: A(x) -> B(y) -> A(x)
    await f.db.prisma.message.createMany({
      data: [
        {
          channelId: ch.id,
          senderAgentId: f.botA.id,
          content: '@Astra 6.3 中 win ack please continue',
          adapterMeta: { agentMentionHop: 0 } as Prisma.InputJsonValue,
          createdAt: new Date(baseTime),
        },
        {
          channelId: ch.id,
          senderAgentId: f.botB.id,
          content: '@shuihu-game-dev received please continue',
          adapterMeta: { agentMentionHop: 1 } as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 2_000),
        },
        {
          channelId: ch.id,
          senderAgentId: f.botA.id,
          content: '@Astra 6.3 中 win ack please continue',
          adapterMeta: { agentMentionHop: 2 } as Prisma.InputJsonValue,
          createdAt: new Date(baseTime + 4_000),
        },
      ],
    });

    // 4th message completes strict repeating A(x)->B(y)->A(x)->B(y) loop
    const loopMsg = (await f.db.prisma.message.create({
      data: {
        channelId: ch.id,
        senderAgentId: f.botB.id,
        content: '@shuihu-game-dev received please continue',
        adapterMeta: { agentMentionHop: 3 } as Prisma.InputJsonValue,
        createdAt: new Date(baseTime + 6_000),
      },
    })) as unknown as MessageRow;

    await f.turnDispatch.dispatchAgentTurnsForMessage({ channelRow: ch, saved: loopMsg });
    expect(f.dispatchedTurns).toHaveLength(0);
    const reloaded = await f.db.prisma.message.findUnique({ where: { id: loopMsg.id } });
    const pause = f.mentionPolicy.getMentionHopPause(
      reloaded?.adapterMeta as Record<string, unknown> | null,
    );
    expect(pause).toMatchObject({
      status: 'paused',
      reason: 'loop_detected',
      limit: 50,
      hop: 3,
      blockedTargets: [{ id: f.botA.id, name: f.botA.name }],
    });

    // Distinct new content from botB at hop 3 would NOT have been tripped after human resumes
    const resumed = await f.turnRetry.continueMentionRelay({
      messageId: loopMsg.id,
      userId: f.ownerId,
      orgId: f.orgId,
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.dispatchedAgentIds).toEqual([f.botA.id]);
  });

  it('enforces public-channel membership on continue-relay (P1-1), avoids false loop pause on repeated controller prompts (P1-2), and recovers cleanly after context/dispatch failures (P1-3)', async () => {
    const f = await setupFixture();

    // Create a PUBLIC channel in the same org where orgNonMemberId has NOT joined
    const pubChannel = (await f.db.prisma.channel.create({
      data: {
        name: 'public-relay-room',
        visibility: 'public',
        kind: 'channel',
        organizationId: f.orgId,
        createdByUserId: f.ownerId,
        maxAgentMentionHops: 2,
      },
    })) as unknown as ChannelRow;
    await f.db.prisma.channelMember.createMany({
      data: [
        { channelId: pubChannel.id, userId: f.ownerId },
        { channelId: pubChannel.id, agentId: f.botA.id },
        { channelId: pubChannel.id, agentId: f.botB.id },
      ],
    });

    // P1-2: Controller bot repeats "处理下一批" 3 times while worker replies distinct batch results -> MUST NOT pause!
    const t0 = Date.now() - 25_000;
    await f.db.prisma.message.createMany({
      data: [
        { channelId: f.channel.id, senderAgentId: f.botA.id, content: '@Astra 6.3 中 win 处理下一批', adapterMeta: { agentMentionHop: 0 } as Prisma.InputJsonValue, createdAt: new Date(t0) },
        { channelId: f.channel.id, senderAgentId: f.botB.id, content: '@shuihu-game-dev 完成第 1 批', adapterMeta: { agentMentionHop: 1 } as Prisma.InputJsonValue, createdAt: new Date(t0 + 2_000) },
        { channelId: f.channel.id, senderAgentId: f.botA.id, content: '@Astra 6.3 中 win 处理下一批', adapterMeta: { agentMentionHop: 2 } as Prisma.InputJsonValue, createdAt: new Date(t0 + 4_000) },
        { channelId: f.channel.id, senderAgentId: f.botB.id, content: '@shuihu-game-dev 完成第 2 批', adapterMeta: { agentMentionHop: 3 } as Prisma.InputJsonValue, createdAt: new Date(t0 + 6_000) },
      ],
    });
    const batch3Prompt = (await f.db.prisma.message.create({
      data: {
        channelId: f.channel.id,
        senderAgentId: f.botA.id,
        content: '@Astra 6.3 中 win 处理下一批',
        adapterMeta: { agentMentionHop: 4 } as Prisma.InputJsonValue,
        createdAt: new Date(t0 + 8_000),
      },
    })) as unknown as MessageRow;
    await f.turnDispatch.dispatchAgentTurnsForMessage({ channelRow: f.channel, saved: batch3Prompt });
    expect(f.dispatchedTurns).toHaveLength(1);
    expect(f.dispatchedTurns[0].agentId).toBe(f.botB.id);
    const batch3Reloaded = await f.db.prisma.message.findUnique({ where: { id: batch3Prompt.id } });
    expect((batch3Reloaded?.adapterMeta as Record<string, unknown> | null)?.mentionHopPause).toBeUndefined();

    // Seed a paused message in the PUBLIC channel
    const pubPaused = (await f.db.prisma.message.create({
      data: {
        channelId: pubChannel.id,
        senderAgentId: f.botA.id,
        content: '@Astra 6.3 中 win run batch 3',
        adapterMeta: { agentMentionHop: 2 } as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;
    await f.turnDispatch.dispatchAgentTurnsForMessage({ channelRow: pubChannel, saved: pubPaused });
    expect(f.dispatchedTurns).toHaveLength(1);

    // P1-1: Same-org user who has NOT joined the public channel gets 403 Forbidden
    await expect(
      f.turnRetry.continueMentionRelay({
        messageId: pubPaused.id,
        userId: f.orgNonMemberId,
        orgId: f.orgId,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Join public channel -> now allowed!
    await f.db.prisma.channelMember.create({
      data: { channelId: pubChannel.id, userId: f.orgNonMemberId },
    });

    // P1-3a: Fault-inject contextBuilder error on 1st attempt -> row stays paused and retryable
    f.contextBuilder.buildContext.mockRejectedValueOnce(new Error('transient context failure'));
    await expect(
      f.turnRetry.continueMentionRelay({
        messageId: pubPaused.id,
        userId: f.orgNonMemberId,
        orgId: f.orgId,
      }),
    ).rejects.toThrow('transient context failure');
    const afterCtxFail = await f.db.prisma.message.findUnique({ where: { id: pubPaused.id } });
    expect(
      f.mentionPolicy.getMentionHopPause(afterCtxFail?.adapterMeta as Record<string, unknown> | null)?.status,
    ).toBe('paused');

    // P1-3b: Fault-inject dispatchTargetList error on 2nd attempt -> rolls back paused -> 3rd attempt dispatches cleanly!
    const dispatchSpy = vi
      .spyOn(f.turnDispatch, 'dispatchTargetList')
      .mockRejectedValueOnce(new Error('transient dispatch failure'));
    await expect(
      f.turnRetry.continueMentionRelay({
        messageId: pubPaused.id,
        userId: f.orgNonMemberId,
        orgId: f.orgId,
      }),
    ).rejects.toThrow('transient dispatch failure');
    dispatchSpy.mockRestore();

    const afterDispatchFail = await f.db.prisma.message.findUnique({ where: { id: pubPaused.id } });
    expect(
      f.mentionPolicy.getMentionHopPause(afterDispatchFail?.adapterMeta as Record<string, unknown> | null)?.status,
    ).toBe('paused');

    // 3rd attempt succeeds and dispatches botB once!
    const recovered = await f.turnRetry.continueMentionRelay({
      messageId: pubPaused.id,
      userId: f.orgNonMemberId,
      orgId: f.orgId,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.alreadyResumed).toBe(false);
    expect(recovered.dispatchedAgentIds).toEqual([f.botB.id]);
    expect(f.dispatchedTurns).toHaveLength(2);
    expect(f.dispatchedTurns[1].agentId).toBe(f.botB.id);
  });

  it('prevents concurrent multi-target partial-failure ABA duplicate dispatch via pausedAt CAS and reports accurate offline dispatch status', async () => {
    const f = await setupFixture();
    const botC = makeAgent('bot-qa', 'Win QA C', f.orgId);
    await f.db.prisma.channelMember.create({
      data: { channelId: f.channel.id, agentId: botC.id },
    });
    f.dispatcher.listAgents.mockImplementation(async () => [f.botA, f.botB, botC]);

    // Pause a multi-target message mentioning BOTH botB and botC
    const multiPaused = (await f.db.prisma.message.create({
      data: {
        channelId: f.channel.id,
        senderAgentId: f.botA.id,
        content: '@Astra 6.3 中 win @Win QA C run multi-target batch',
        adapterMeta: {
          agentMentionHop: 2,
          mentionHopPause: {
            status: 'paused',
            reason: 'hop_limit',
            limit: 2,
            hop: 2,
            blockedTargets: [
              { id: f.botB.id, name: f.botB.name },
              { id: botC.id, name: botC.name },
            ],
            pausedAt: 1_750_000_000_000,
          },
        } as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;

    // Request 2 stalls inside buildContext while Request 1 dispatches botB, fails on botC, and rolls back to [botC] with a newer pausedAt
    let releaseReq2!: () => void;
    const req2Gate = new Promise<void>((resolve) => { releaseReq2 = resolve; });
    const req2InBuild = new Promise<void>((resolve) => {
      let buildCalls = 0;
      f.contextBuilder.buildContext.mockImplementation(async (p: { saved: MessageRow }) => {
        buildCalls += 1;
        if (buildCalls === 2) {
          resolve();
          await req2Gate;
        }
        return {
          senderId: p.saved.senderAgentId ?? f.ownerId,
          senderName: f.botA.name,
          request: p.saved,
          triggerAttachments: [],
          attachmentSourceId: null,
          attachmentNote: '',
          historyMessages: [],
        };
      });
    });

    // Request 1 dispatches botB OK, then throws on botC
    let failBotCOnce = true;
    f.dispatcher.dispatchTurn.mockImplementation(async (req: { agent: ResolvedAgent; turnId: string; triggerMessage: { id: string } }) => {
      if (req.agent.id === botC.id && failBotCOnce) {
        failBotCOnce = false;
        throw new Error('transient botC dispatch failure');
      }
      f.dispatchedTurns.push({
        agentId: req.agent.id,
        turnId: req.turnId,
        triggerMessageId: req.triggerMessage.id,
      });
      return { ok: true, adapterType: 'gateway' };
    });

    const req1Promise = f.turnRetry.continueMentionRelay({
      messageId: multiPaused.id,
      userId: f.ownerId,
      orgId: f.orgId,
    });
    const req2Promise = f.turnRetry.continueMentionRelay({
      messageId: multiPaused.id,
      userId: f.ownerId,
      orgId: f.orgId,
    });

    await req2InBuild;
    await expect(req1Promise).rejects.toThrow('transient botC dispatch failure');

    // Now release stale Request 2 -> its pausedAt CAS MUST fail with 409 ConflictException (botB is NOT dispatched a second time!)
    releaseReq2();
    await expect(req2Promise).rejects.toBeInstanceOf(ConflictException);
    expect(f.dispatchedTurns.map((t) => t.agentId)).toEqual([f.botB.id]);

    // Fresh retry dispatches ONLY remaining botC -> exact sequence [botB, botC] with ZERO duplicates!
    const finalRes = await f.turnRetry.continueMentionRelay({
      messageId: multiPaused.id,
      userId: f.ownerId,
      orgId: f.orgId,
    });
    expect(finalRes.ok).toBe(true);
    expect(finalRes.dispatchedAgentIds).toEqual([botC.id]);
    expect(f.dispatchedTurns.map((t) => t.agentId)).toEqual([f.botB.id, botC.id]);

    // P2 regression: when target gateway is offline (dispatchTurn returns { ok: false }), report ok=false & dispatchedAgentIds=[]
    const offlinePaused = (await f.db.prisma.message.create({
      data: {
        channelId: f.channel.id,
        senderAgentId: f.botA.id,
        content: '@Astra 6.3 中 win offline target check',
        adapterMeta: {
          agentMentionHop: 2,
          mentionHopPause: {
            status: 'paused',
            reason: 'hop_limit',
            limit: 2,
            hop: 2,
            blockedTargets: [{ id: f.botB.id, name: f.botB.name }],
            pausedAt: 1_750_000_001_000,
          },
        } as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;
    f.dispatcher.dispatchTurn.mockResolvedValueOnce({
      ok: false,
      adapterType: 'gateway',
      error: 'Agent offline',
    });
    const offlineRes = await f.turnRetry.continueMentionRelay({
      messageId: offlinePaused.id,
      userId: f.ownerId,
      orgId: f.orgId,
    });
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.dispatchedAgentIds).toEqual([]);
    expect((offlineRes as { failedAgentIds?: string[] }).failedAgentIds).toEqual([f.botB.id]);
  });
});
