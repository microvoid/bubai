import { Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import { and, eq, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../common/constants/injection-tokens.js';
import { AppConfigService } from '../config/app-config.service.js';

@Injectable()
export class WorkspaceAccessPolicy {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
  ) {}

  async listOrgMemberIds(organizationId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ userId: authSchema.member.userId })
      .from(authSchema.member)
      .where(eq(authSchema.member.organizationId, organizationId));
    return new Set(rows.map((r) => r.userId));
  }

  async isOrgMember(userId: string, organizationId?: string | null): Promise<boolean> {
    if (!organizationId) return true;
    const [row] = await this.db
      .select({ id: authSchema.member.id })
      .from(authSchema.member)
      .where(
        and(
          eq(authSchema.member.organizationId, organizationId),
          eq(authSchema.member.userId, userId),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async hasWorkspaceAccess(userId: string, organizationId: string | null): Promise<boolean> {
    return organizationId ? this.isOrgMember(userId, organizationId) : !this.config.authRequired;
  }
}
