import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import type { AppConfigService } from '../../../config/app-config.service.js';
import { AgentRuntimePolicy } from './agent-runtime.policy.js';

function createPolicy(options: {
  authRequired?: boolean;
  userRole?: string | null;
  membershipFound?: boolean;
}) {
  const prisma = {
    user: {
      findUnique: vi.fn(async () =>
        options.userRole !== undefined && options.userRole !== null
          ? { role: options.userRole }
          : null,
      ),
    },
    member: {
      findFirst: vi.fn(async () => (options.membershipFound ? { id: 'mem_1' } : null)),
    },
  };
  const config = {
    authRequired: options.authRequired ?? true,
  };
  const policy = new AgentRuntimePolicy(
    prisma as unknown as ChatPrismaClient,
    config as unknown as AppConfigService,
  );
  return { policy, prisma };
}

describe('AgentRuntimePolicy', () => {
  it('allows the agent owner directly', async () => {
    const { policy, prisma } = createPolicy({ authRequired: true });
    const allowed = await policy.canManageRuntime(
      { ownerUserId: 'user_owner', organizationId: 'org_1' },
      'user_owner',
      'user_owner',
      'org_1',
    );
    expect(allowed).toBe(true);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.member.findFirst).not.toHaveBeenCalled();
  });

  it('allows a global admin', async () => {
    const { policy, prisma } = createPolicy({ authRequired: true, userRole: 'admin' });
    const allowed = await policy.canManageRuntime(
      { ownerUserId: 'user_owner', organizationId: 'org_1' },
      'user_admin',
      'user_admin',
      'org_1',
    );
    expect(allowed).toBe(true);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user_admin' },
      select: { role: true },
    });
    expect(prisma.member.findFirst).not.toHaveBeenCalled();
  });

  it('allows a workspace owner or admin', async () => {
    const { policy, prisma } = createPolicy({
      authRequired: true,
      userRole: 'user',
      membershipFound: true,
    });
    const allowed = await policy.canManageRuntime(
      { ownerUserId: 'user_owner', organizationId: 'org_1' },
      'ws_admin',
      'ws_admin',
      'org_1',
    );
    expect(allowed).toBe(true);
    expect(prisma.member.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org_1',
        userId: 'ws_admin',
        role: { in: ['owner', 'admin'] },
      },
      select: { id: true },
    });
  });

  it('denies a regular workspace member', async () => {
    const { policy } = createPolicy({
      authRequired: true,
      userRole: 'user',
      membershipFound: false,
    });
    const allowed = await policy.canManageRuntime(
      { ownerUserId: 'user_owner', organizationId: 'org_1' },
      'user_member',
      'user_member',
      'org_1',
    );
    expect(allowed).toBe(false);
  });

  it('falls back to viewer/unowned check when authRequired is false and actorUserId is absent', async () => {
    const { policy } = createPolicy({ authRequired: false });

    expect(
      await policy.canManageRuntime(
        { ownerUserId: null, organizationId: null },
        null,
        'viewer_1',
        null,
      ),
    ).toBe(true);

    expect(
      await policy.canManageRuntime(
        { ownerUserId: 'viewer_1', organizationId: null },
        null,
        'viewer_1',
        null,
      ),
    ).toBe(true);

    expect(
      await policy.canManageRuntime(
        { ownerUserId: 'owner_other', organizationId: null },
        null,
        'viewer_1',
        null,
      ),
    ).toBe(false);
  });

  it('when authRequired is true and ownerUserId is null, denies regular members and unauthenticated callers but allows admins', async () => {
    const { policy: memberPolicy } = createPolicy({
      authRequired: true,
      userRole: 'user',
      membershipFound: false,
    });
    expect(
      await memberPolicy.canManageRuntime(
        { ownerUserId: null, organizationId: 'org_1' },
        null,
        'viewer_1',
        'org_1',
      ),
    ).toBe(false);
    expect(
      await memberPolicy.canManageRuntime(
        { ownerUserId: null, organizationId: 'org_1' },
        'user_member',
        'user_member',
        'org_1',
      ),
    ).toBe(false);

    const { policy: globalAdminPolicy } = createPolicy({
      authRequired: true,
      userRole: 'admin',
      membershipFound: false,
    });
    expect(
      await globalAdminPolicy.canManageRuntime(
        { ownerUserId: null, organizationId: 'org_1' },
        'user_admin',
        'user_admin',
        'org_1',
      ),
    ).toBe(true);

    const { policy: wsAdminPolicy } = createPolicy({
      authRequired: true,
      userRole: 'user',
      membershipFound: true,
    });
    expect(
      await wsAdminPolicy.canManageRuntime(
        { ownerUserId: null, organizationId: 'org_1' },
        'ws_admin',
        'ws_admin',
        'org_1',
      ),
    ).toBe(true);
  });
});
