import { describe, expect, it } from 'vitest';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { AgentMentionPolicy, DEFAULT_MAX_AGENT_MENTION_HOPS } from './agent-mention.policy.js';

function makeAgent(id: string, name: string): ResolvedAgent {
  return {
    id,
    name,
    defaultName: name,
    adapterType: 'gateway',
    capabilities: [],
    archived: false,
    online: true,
    organizationId: null,
    ownerUserId: null,
    externalId: id,
    description: null,
    systemPrompt: null,
    avatarUrl: null,
    cliId: 'agent',
    workingDir: null,
    webhookUrl: null,
    webhookSecret: null,
    lastSeenAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('AgentMentionPolicy', () => {
  const policy = new AgentMentionPolicy({ maxAgentMentionHopsRaw: '3' } as AppConfigService);
  const alpha = makeAgent('agent-alpha', 'Alpha');
  const beta = makeAgent('agent-beta', 'Beta');

  it('defaults to 50 rounds in both AppConfigService and AgentMentionPolicy', () => {
    expect(DEFAULT_MAX_AGENT_MENTION_HOPS).toBe(50);
    const defaultConfig = new AppConfigService({} as NodeJS.ProcessEnv);
    expect(defaultConfig.maxAgentMentionHops).toBe(50);
    const defaultPolicy = new AgentMentionPolicy(defaultConfig);
    expect(defaultPolicy.maxAgentMentionHops).toBe(50);
    expect(defaultPolicy.resolveEffectiveMaxAgentMentionHops(null)).toBe(50);
    expect(defaultPolicy.resolveEffectiveMaxAgentMentionHops(undefined)).toBe(50);
    expect(defaultPolicy.resolveEffectiveMaxAgentMentionHops(0)).toBe(0);
    expect(defaultPolicy.resolveEffectiveMaxAgentMentionHops(100)).toBe(100);
  });

  it('selects structured mentions and respects channel membership', () => {
    const res = policy.selectAgentReplyTargets({
      content: 'hello',
      mentions: [{ id: 'agent-alpha', role: 'agent' }, { id: 'agent-beta', role: 'agent' }],
      knownAgents: [alpha, beta],
      channelAgentIds: new Set(['agent-alpha']),
      autoReplyBotIds: new Set(),
      enforceChannelMembership: true,
      senderAgentId: null,
      currentHop: 0,
      maxAgentMentionHops: 3,
      findMentionedAgents: () => [],
    });

    expect(res.hopLimitReached).toBe(false);
    expect(res.blockedTargets).toEqual([]);
    expect(res.nextHop).toBe(0);
    expect(res.targets.map((a) => a.id)).toEqual(['agent-alpha']);
  });

  it('increments hop count for agent-to-agent mentions, captures blockedTargets at limit, and does not false-trigger without mentions', () => {
    const allowed = policy.selectAgentReplyTargets({
      content: '@Beta please check',
      knownAgents: [alpha, beta],
      channelAgentIds: new Set(['agent-alpha', 'agent-beta']),
      autoReplyBotIds: new Set(['agent-beta']),
      enforceChannelMembership: true,
      senderAgentId: 'agent-alpha',
      currentHop: 1,
      maxAgentMentionHops: 2,
      findMentionedAgents: () => [beta],
    });
    expect(allowed.hopLimitReached).toBe(false);
    expect(allowed.blockedTargets).toEqual([]);
    expect(allowed.nextHop).toBe(2);
    expect(allowed.targets.map((a) => a.id)).toEqual(['agent-beta']);

    const blocked = policy.selectAgentReplyTargets({
      content: '@Beta please check',
      knownAgents: [alpha, beta],
      channelAgentIds: new Set(['agent-alpha', 'agent-beta']),
      autoReplyBotIds: new Set(),
      enforceChannelMembership: true,
      senderAgentId: 'agent-alpha',
      currentHop: 2,
      maxAgentMentionHops: 2,
      findMentionedAgents: () => [beta],
    });
    expect(blocked.hopLimitReached).toBe(true);
    expect(blocked.targets).toEqual([]);
    expect(blocked.blockedTargets.map((a) => a.id)).toEqual(['agent-beta']);

    // Anti-example: agent at hop limit summarizing to human with NO @mentions
    const noMentionAtLimit = policy.selectAgentReplyTargets({
      content: 'All batches finished, summary for human.',
      knownAgents: [alpha, beta],
      channelAgentIds: new Set(['agent-alpha', 'agent-beta']),
      autoReplyBotIds: new Set(),
      enforceChannelMembership: true,
      senderAgentId: 'agent-alpha',
      currentHop: 2,
      maxAgentMentionHops: 2,
      findMentionedAgents: () => [],
    });
    expect(noMentionAtLimit.hopLimitReached).toBe(false);
    expect(noMentionAtLimit.blockedTargets).toEqual([]);
    expect(noMentionAtLimit.targets).toEqual([]);
  });

  it('detects strict repetitive mention loops without false-positiving on productive multi-batch Dev <-> QA exchanges', () => {
    const now = 1_800_000_000_000;

    // Productive A <-> B multi-batch exchange (distinct content each round)
    expect(
      policy.detectRepetitiveMentionLoop({
        senderAgentId: 'agent-alpha',
        content: '@Beta please run batch 4 verification on build 104',
        currentHop: 6,
        nowMs: now,
        recentMessagesNewestFirst: [
          { senderAgentId: 'agent-beta', content: '@Alpha batch 3 logs attached', createdAtMs: now - 20_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta please run batch 3 verification on build 103', createdAtMs: now - 40_000 },
          { senderAgentId: 'agent-beta', content: '@Alpha batch 2 logs attached', createdAtMs: now - 60_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta please run batch 2 verification on build 102', createdAtMs: now - 80_000 },
        ],
      }),
    ).toBe(false);

    // P1-2 regression: controller bot repeats identical "处理下一批" command while worker produces distinct outputs
    expect(
      policy.detectRepetitiveMentionLoop({
        senderAgentId: 'agent-alpha',
        content: '@Beta 处理下一批',
        currentHop: 4,
        nowMs: now,
        recentMessagesNewestFirst: [
          { senderAgentId: 'agent-beta', content: '@Alpha 完成第 2 批', createdAtMs: now - 10_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta 处理下一批', createdAtMs: now - 20_000 },
          { senderAgentId: 'agent-beta', content: '@Alpha 完成第 1 批', createdAtMs: now - 30_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta 处理下一批', createdAtMs: now - 40_000 },
        ],
      }),
    ).toBe(false);

    // 1-step self spam: A(x) -> A(x) -> A(x) with nobody producing new content in between
    expect(
      policy.detectRepetitiveMentionLoop({
        senderAgentId: 'agent-alpha',
        content: '@Beta ping',
        currentHop: 2,
        nowMs: now,
        recentMessagesNewestFirst: [
          { senderAgentId: 'agent-alpha', content: '@Beta ping', createdAtMs: now - 5_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta ping', createdAtMs: now - 10_000 },
        ],
      }),
    ).toBe(true);

    // 3-step echo ring: A(x) -> B(y) -> C(z) -> A(x) -> B(y) -> C(z)
    expect(
      policy.detectRepetitiveMentionLoop({
        senderAgentId: 'agent-gamma',
        content: '@Alpha ring z',
        currentHop: 5,
        nowMs: now,
        recentMessagesNewestFirst: [
          { senderAgentId: 'agent-beta', content: '@Gamma ring y', createdAtMs: now - 5_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta ring x', createdAtMs: now - 10_000 },
          { senderAgentId: 'agent-gamma', content: '@Alpha ring z', createdAtMs: now - 15_000 },
          { senderAgentId: 'agent-beta', content: '@Gamma ring y', createdAtMs: now - 20_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta ring x', createdAtMs: now - 25_000 },
        ],
      }),
    ).toBe(true);

    // Strict 2-step echo ping-pong: A(x) -> B(y) -> A(x) -> B(y)
    expect(
      policy.detectRepetitiveMentionLoop({
        senderAgentId: 'agent-beta',
        content: '@Alpha   got it, please continue!',
        currentHop: 3,
        nowMs: now,
        recentMessagesNewestFirst: [
          { senderAgentId: 'agent-alpha', content: '@Beta ack, your turn', createdAtMs: now - 5_000 },
          { senderAgentId: 'agent-beta', content: '@Alpha got it, please continue!', createdAtMs: now - 10_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta ack, your turn', createdAtMs: now - 15_000 },
        ],
      }),
    ).toBe(true);

    // Human-resumed checkpoint resets the loop scan window
    expect(
      policy.detectRepetitiveMentionLoop({
        senderAgentId: 'agent-beta',
        content: '@Alpha got it, please continue!',
        currentHop: 3,
        nowMs: now,
        recentMessagesNewestFirst: [
          {
            senderAgentId: 'agent-alpha',
            content: '@Beta ack, your turn',
            createdAtMs: now - 5_000,
            adapterMeta: {
              mentionHopPause: {
                status: 'resumed',
                reason: 'loop_detected',
                limit: 50,
                hop: 3,
                blockedTargets: [{ id: 'agent-beta', name: 'Beta' }],
                pausedAt: now - 6_000,
                resumedAt: now - 4_000,
                resumedByUserId: 'u-1',
              },
            },
          },
          { senderAgentId: 'agent-beta', content: '@Alpha got it, please continue!', createdAtMs: now - 10_000 },
          { senderAgentId: 'agent-alpha', content: '@Beta ack, your turn', createdAtMs: now - 15_000 },
        ],
      }),
    ).toBe(false);
  });
});
