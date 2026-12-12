import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { WorkspaceQuotaService } from './workspace-quota.service.js';

export interface BetterAuthOrgQuotaCheckInput {
  normalizedPath: string;
  reqJson: Record<string, unknown> | null;
  session: {
    userId: string;
    organizationId: string | null;
    user: { id: string; email: string };
  } | null;
}

const BETTER_AUTH_QUOTA_PATHS = new Set([
  '/api/auth/organization/create',
  '/api/auth/organization/invite-member',
  '/api/auth/organization/accept-invitation',
  '/api/auth/organization/add-member',
]);

@Injectable()
export class BetterAuthQuotaService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly workspaceQuota: WorkspaceQuotaService,
  ) {}

  static isBetterAuthQuotaPath(normalizedPath: string): boolean {
    return BETTER_AUTH_QUOTA_PATHS.has(normalizedPath);
  }

  async checkOrgQuota(input: BetterAuthOrgQuotaCheckInput): Promise<void> {
    if (this.workspaceQuota.quotaMode === 'off' || !input.session) return;
    const { normalizedPath, reqJson, session } = input;

    if (normalizedPath === '/api/auth/organization/create') {
      await this.workspaceQuota.assertCanCreateFreeWorkspace(session.userId);
      return;
    }

    if (normalizedPath === '/api/auth/organization/invite-member') {
      const orgId =
        (typeof reqJson?.organizationId === 'string' && reqJson.organizationId.trim()) ||
        session.organizationId;
      if (!orgId) return;
      const callerMember = await this.prisma.member.findFirst({
        where: { organizationId: orgId, userId: session.userId },
        select: { role: true },
      });
      if (!callerMember || !this.isOrgAdminRole(callerMember.role)) return;
      if (reqJson?.resend === true && typeof reqJson.email === 'string' && reqJson.email.trim()) {
        const existingPending = await this.prisma.invitation.findFirst({
          where: {
            organizationId: orgId,
            email: reqJson.email.trim().toLowerCase(),
            status: 'pending',
            expiresAt: { gt: new Date() },
          },
          select: { id: true },
        });
        if (existingPending) return;
      }
      await this.workspaceQuota.assertCanAddMember(orgId, { includePendingInvitations: true });
      return;
    }

    if (normalizedPath === '/api/auth/organization/accept-invitation') {
      const invitationId =
        typeof reqJson?.invitationId === 'string' ? reqJson.invitationId.trim() : '';
      if (!invitationId) return;
      const inv = await this.prisma.invitation.findUnique({
        where: { id: invitationId },
        select: { organizationId: true, email: true, status: true, expiresAt: true },
      });
      if (!inv || inv.status !== 'pending' || inv.expiresAt.getTime() <= Date.now()) return;
      if (inv.email.trim().toLowerCase() !== session.user.email.trim().toLowerCase()) return;
      const alreadyMember = await this.prisma.member.findFirst({
        where: { organizationId: inv.organizationId, userId: session.userId },
        select: { id: true },
      });
      if (alreadyMember) return;
      await this.workspaceQuota.assertCanAddMember(inv.organizationId, {
        includePendingInvitations: false,
      });
      return;
    }

    if (normalizedPath === '/api/auth/organization/add-member') {
      const orgId =
        (typeof reqJson?.organizationId === 'string' && reqJson.organizationId.trim()) ||
        session.organizationId;
      const targetUserId = typeof reqJson?.userId === 'string' ? reqJson.userId.trim() : '';
      if (!orgId || !targetUserId) return;
      const [callerMember, callerUser, targetUser, alreadyMember, activeAgent] = await Promise.all([
        this.prisma.member.findFirst({
          where: { organizationId: orgId, userId: session.userId },
          select: { role: true },
        }),
        this.prisma.user.findUnique({ where: { id: session.userId }, select: { role: true } }),
        this.prisma.user.findUnique({ where: { id: targetUserId }, select: { kind: true } }),
        this.prisma.member.findFirst({
          where: { organizationId: orgId, userId: targetUserId },
          select: { id: true },
        }),
        this.prisma.agentProfile.findFirst({
          where: { organizationId: orgId, agentId: targetUserId, archived: false },
          select: { agentId: true },
        }),
      ]);
      if (callerUser?.role !== 'admin' && (!callerMember || !this.isOrgAdminRole(callerMember.role))) {
        return;
      }
      if (!targetUser || alreadyMember || activeAgent) return;
      await this.workspaceQuota.assertCanAddMember(orgId, {
        includePendingInvitations: false,
      });
    }
  }

  private isOrgAdminRole(role: string | null | undefined): boolean {
    if (!role) return false;
    return role
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .some((part) => part === 'owner' || part === 'admin');
  }
}
