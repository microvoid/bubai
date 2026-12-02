import { describe, expect, it } from 'vitest';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { AgentMentionPolicy } from './agent-mention.policy.js';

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
    expect(res.nextHop).toBe(0);
    expect(res.targets.map((a) => a.id)).toEqual(['agent-alpha']);
  });

  it('increments hop count for agent-to-agent mentions and blocks when hop limit reached', () => {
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
  });
});
