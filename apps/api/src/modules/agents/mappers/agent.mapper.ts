import { Injectable } from '@nestjs/common';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';

@Injectable()
export class AgentMapper {
  toPublicAgent(agent: ResolvedAgent) {
    return {
      id: agent.id,
      name: agent.name,
      role: 'agent' as const,
      avatarUrl: agent.avatarUrl || undefined,
      description: agent.description || undefined,
      archived: agent.archived,
      workingDir: agent.workingDir || undefined,
      status: agent.online ? ('online' as const) : ('offline' as const),
      cliId: agent.cliId || undefined,
      adapterType: agent.adapterType,
      capabilities: agent.capabilities,
    };
  }

  toParticipantAgent(agent: ResolvedAgent) {
    return {
      ...this.toPublicAgent(agent),
      createdAt: agent.createdAt ?? undefined,
    };
  }
}
