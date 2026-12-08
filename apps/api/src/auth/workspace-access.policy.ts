import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../common/constants/injection-tokens.js';
import { AppConfigService } from '../config/app-config.service.js';

@Injectable()
export class WorkspaceAccessPolicy {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
  ) {}

  async listOrgMemberIds(organizationId: string): Promise<Set<string>> {
    const rows = await this.prisma.member.findMany({
      where: { organizationId },
      select: { userId: true },
    });
    return new Set(rows.map((r) => r.userId));
  }

  async isOrgMember(userId: string, organizationId?: string | null): Promise<boolean> {
    if (!organizationId) return true;
    const row = await this.prisma.member.findFirst({
      where: { organizationId, userId },
      select: { id: true },
    });
    return Boolean(row);
  }

  async getWorkspaceAccess(
    userId: string,
    organizationId: string | null,
  ): Promise<{ allowed: boolean; role: string | null }> {
    if (!organizationId) {
      return { allowed: !this.config.authRequired, role: null };
    }
    const row = await this.prisma.member.findFirst({
      where: { organizationId, userId },
      select: { id: true, role: true },
    });
    return row ? { allowed: true, role: row.role ?? null } : { allowed: false, role: null };
  }

  async hasWorkspaceAccess(userId: string, organizationId: string | null): Promise<boolean> {
    return organizationId ? this.isOrgMember(userId, organizationId) : !this.config.authRequired;
  }
}
