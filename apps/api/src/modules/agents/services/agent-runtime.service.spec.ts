import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@bubai/db';
import type { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PresenceChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import type { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { UpdateAgentRuntimeSchema } from '../dto/agent.dto.js';
import type { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import type { AgentsService } from './agents.service.js';
import { AgentRuntimeService } from './agent-runtime.service.js';

function createResolvedAgent(overrides: Partial<ResolvedAgent> = {}): ResolvedAgent {
  return {
    id: 'bot_1',
    organizationId: 'org_1',
    ownerUserId: 'user_owner',
    name: 'Local Codex',
    defaultName: 'Local Codex',
    adapterType: 'gateway',
    externalId: 'ext_1',
    cliId: 'codex-app',
    workingDir: '/tmp/project',
    description: null,
    systemPrompt: null,
    avatarUrl: null,
    capabilities: ['progress_steps', 'interactive_ask', 'runtime_config'],
    runtime: { model: 'gpt-5', reasoningEffort: 'medium' },
    webhookUrl: null,
    webhookSecret: null,
    archived: false,
    online: true,
    lastSeenAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function createHarness(options: {
  hasWorkspaceAccess?: boolean;
  isOrgMember?: boolean;
  agent?: ResolvedAgent | null;
  canManageRuntime?: boolean;
  requestRuntimeUpdate?: ReturnType<typeof vi.fn>;
  detail?: Record<string, unknown> | null;
} = {}) {
  const prisma = {
    $executeRaw: vi.fn(async () => 1),
  };
  const workspaceAccess = {
    hasWorkspaceAccess: vi.fn(async () => options.hasWorkspaceAccess ?? true),
    isOrgMember: vi.fn(async () => options.isOrgMember ?? true),
  };
  const requestRuntimeUpdate =
    options.requestRuntimeUpdate ??
    vi.fn(async () => ({ model: 'gpt-5.4', reasoningEffort: 'high' }));
  const dispatcher = {
    getAgent: vi.fn(async () => (options.agent === undefined ? createResolvedAgent() : options.agent)),
    gateway: {
      requestRuntimeUpdate,
    },
  };
  const runtimePolicy = {
    canManageRuntime: vi.fn(async () => options.canManageRuntime ?? true),
  };
  const detail =
    options.detail === undefined
      ? {
          id: 'bot_1',
          name: 'Local Codex',
          canManage: true,
          canManageRuntime: true,
          runtime: { model: 'gpt-5.4', reasoningEffort: 'high' },
        }
      : options.detail;
  const agentsService = {
    buildAgentDetail: vi.fn(async () => detail),
  };
  const events = new EventEmitter2();
  const emitSpy = vi.spyOn(events, 'emit');

  const service = new AgentRuntimeService(
    prisma as unknown as ChatPrismaClient,
    workspaceAccess as unknown as WorkspaceAccessPolicy,
    dispatcher as unknown as AgentDispatcherService,
    runtimePolicy as unknown as AgentRuntimePolicy,
    agentsService as unknown as AgentsService,
    events,
  );

  return {
    service,
    prisma,
    workspaceAccess,
    dispatcher,
    requestRuntimeUpdate,
    runtimePolicy,
    agentsService,
    emitSpy,
    detail,
  };
}

describe('AgentRuntimeService', () => {
  it('throws 403 Forbidden when caller is not allowed to manage runtime', async () => {
    const { service, requestRuntimeUpdate, prisma } = createHarness({
      canManageRuntime: false,
    });

    await expect(
      service.updateAgentRuntime('bot_1', 'user_member', 'user_member', 'org_1', {
        model: 'gpt-5.4',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(requestRuntimeUpdate).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('throws 404 NotFound when agent does not belong to the caller organization', async () => {
    const { service, dispatcher } = createHarness({
      isOrgMember: false,
    });

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_other', {
        model: 'gpt-5.4',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(dispatcher.getAgent).not.toHaveBeenCalled();
  });

  it('throws 400 BadRequest when patch body is empty {}', async () => {
    const { service, requestRuntimeUpdate, prisma } = createHarness();

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {}),
    ).rejects.toThrow(new BadRequestException('At least one runtime field must be provided'));

    expect(requestRuntimeUpdate).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('throws 400 BadRequest for invalid reasoningEffort or serviceTier', async () => {
    const { service, requestRuntimeUpdate } = createHarness();

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
        reasoningEffort: 'ultra-invalid',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
        serviceTier: 'super-invalid',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(requestRuntimeUpdate).not.toHaveBeenCalled();
  });

  it('propagates 409 Conflict when the agent is offline', async () => {
    const requestRuntimeUpdate = vi.fn(async () => {
      throw new ConflictException('Agent is offline (not connected to /ws/bot)');
    });
    const { service, prisma, emitSpy } = createHarness({ requestRuntimeUpdate });

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
        model: 'gpt-5.4',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it('writes DB once, emits PresenceChangedEvent once, and returns latest detail after ACK', async () => {
    const { service, prisma, requestRuntimeUpdate, agentsService, emitSpy, detail } =
      createHarness();

    const result = await service.updateAgentRuntime(
      'bot_1',
      'user_owner',
      'user_owner',
      'org_1',
      {
        model: 'gpt-5.4',
        reasoningEffort: 'high',
      },
    );

    expect(requestRuntimeUpdate).toHaveBeenCalledTimes(1);
    expect(requestRuntimeUpdate).toHaveBeenCalledWith({
      agentId: 'bot_1',
      externalId: 'ext_1',
      runtime: { model: 'gpt-5.4', reasoningEffort: 'high' },
    });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledWith(
      EventNames.PresenceChanged,
      expect.any(PresenceChangedEvent),
    );
    expect((emitSpy.mock.calls[0]?.[1] as PresenceChangedEvent).organizationId).toBe('org_1');
    expect(agentsService.buildAgentDetail).toHaveBeenCalledWith(
      'bot_1',
      'user_owner',
      'org_1',
      'user_owner',
    );
    expect(result).toEqual({ agent: detail });
  });

  it('validates and forwards workspaceMode and worktreeBase runtime patches', async () => {
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        workspaceMode: 'worktree-auto',
        worktreeBase: 'origin/main',
      }).success,
    ).toBe(true);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        workspaceMode: null,
        worktreeBase: null,
      }).success,
    ).toBe(true);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        workspaceMode: 'invalid-mode',
      }).success,
    ).toBe(false);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        worktreeBase: 'a'.repeat(129),
      }).success,
    ).toBe(false);

    const requestRuntimeUpdate = vi.fn(async () => ({
      model: 'gpt-5',
      reasoningEffort: 'medium',
      workspaceMode: 'worktree-auto' as const,
      worktreeBase: 'origin/main',
    }));
    const { service, prisma } = createHarness({ requestRuntimeUpdate });

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
        worktreeBase: '--bad-ref',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(requestRuntimeUpdate).not.toHaveBeenCalled();

    await service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
      workspaceMode: 'worktree-auto',
      worktreeBase: 'origin/main',
    });
    expect(requestRuntimeUpdate).toHaveBeenCalledWith({
      agentId: 'bot_1',
      externalId: 'ext_1',
      runtime: { workspaceMode: 'worktree-auto', worktreeBase: 'origin/main' },
    });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('validates and forwards responseStyle and delegateVisibility runtime patches', async () => {
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        responseStyle: 'concise',
        delegateVisibility: 'thread',
      }).success,
    ).toBe(true);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        responseStyle: 'balanced',
        delegateVisibility: 'progress-only',
      }).success,
    ).toBe(true);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        responseStyle: 'detailed',
      }).success,
    ).toBe(true);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        responseStyle: null,
        delegateVisibility: null,
      }).success,
    ).toBe(true);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        responseStyle: 'verbose',
      }).success,
    ).toBe(false);
    expect(
      UpdateAgentRuntimeSchema.safeParse({
        delegateVisibility: 'channel',
      }).success,
    ).toBe(false);

    const requestRuntimeUpdate = vi.fn(async () => ({
      model: 'gpt-5',
      reasoningEffort: 'medium',
      responseStyle: 'concise' as const,
      delegateVisibility: 'thread' as const,
    }));
    const { service, prisma } = createHarness({ requestRuntimeUpdate });

    await expect(
      service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
        responseStyle: 'invalid' as 'concise',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(requestRuntimeUpdate).not.toHaveBeenCalled();

    await service.updateAgentRuntime('bot_1', 'user_owner', 'user_owner', 'org_1', {
      responseStyle: 'concise',
      delegateVisibility: 'thread',
    });
    expect(requestRuntimeUpdate).toHaveBeenCalledWith({
      agentId: 'bot_1',
      externalId: 'ext_1',
      runtime: { responseStyle: 'concise', delegateVisibility: 'thread' },
    });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
