import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import type { BotmuxPendingAsk, BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { ToolPermissionTurnsService } from '../../agents/services/tool-permission-turns.service.js';

@Injectable()
export class SessionAccessPolicy {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly dispatcher: AgentDispatcherService,
    private readonly toolPermissions: ToolPermissionTurnsService,
  ) {}

  async sessionChannelAccess(
    sessionIds: string[],
    organizationId?: string | null,
    viewerId?: string | null,
  ): Promise<Map<string, boolean>> {
    const access = new Map<string, boolean>();
    if (!sessionIds.length) return access;
    const idList = Prisma.join(sessionIds);
    const accessCond = viewerId
      ? Prisma.sql`(
          c.kind <> 'bridge'
          AND (
            (c.kind <> 'dm' AND c.visibility <> 'private')
            OR c.created_by_user_id = ${viewerId}
            OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ${viewerId})
            OR (c.kind = 'dm' AND ('u:' || ${viewerId}) = ANY(string_to_array(c.dm_key, '|')))
          )
        )`
      : Prisma.sql`(c.kind NOT IN ('dm', 'bridge') AND c.visibility <> 'private')`;
    const visibleExpr = organizationId
      ? Prisma.sql`COALESCE((c.organization_id = ${organizationId} AND ${accessCond}), false)`
      : Prisma.sql`COALESCE(${accessCond}, false)`;

    const [bindings, records] = await Promise.all([
      this.prisma.$queryRaw<Array<{ sessionId: string; visible: boolean }>>(Prisma.sql`
        SELECT DISTINCT b.session_id AS "sessionId", ${visibleExpr} AS "visible"
        FROM botmux_bindings b
        INNER JOIN channels c ON c.id = b.channel_id
        WHERE b.session_id IN (${idList})
      `),
      this.prisma.$queryRaw<Array<{ sessionId: string | null; visible: boolean }>>(Prisma.sql`
        SELECT DISTINCT m.botmux_session_id AS "sessionId", ${visibleExpr} AS "visible"
        FROM messages m
        INNER JOIN channels c ON c.id = m.channel_id
        WHERE m.botmux_session_id IN (${idList})
      `),
    ]);
    for (const row of [...bindings, ...records]) {
      if (row.sessionId) {
        access.set(row.sessionId, (access.get(row.sessionId) ?? true) && Boolean(row.visible));
      }
    }
    return access;
  }

  async visibleSessionRecords<T extends { sessionId?: string; larkAppId?: string }>(
    records: T[],
    organizationId?: string | null,
    viewerId?: string | null,
  ): Promise<T[]> {
    if (!records.length || (!organizationId && this.config.authRequired)) return [];
    if (
      organizationId &&
      (!viewerId || !(await this.workspaceAccess.isOrgMember(viewerId, organizationId)))
    ) {
      return [];
    }
    const ids = [...new Set(records.flatMap((row) => (row.sessionId ? [row.sessionId] : [])))];
    const [access, agents] = await Promise.all([
      this.sessionChannelAccess(ids, organizationId, viewerId),
      organizationId ? this.workspaceAccess.listOrgMemberIds(organizationId) : null,
    ]);
    return records.filter((row) => {
      const bound = row.sessionId ? access.get(row.sessionId) : undefined;
      if (bound !== undefined) return bound;
      return !agents || Boolean(row.larkAppId && agents.has(row.larkAppId));
    });
  }

  async listSessionsForOrg(
    organizationId?: string | null,
    viewerId?: string | null,
    preloaded?: BotmuxSession[],
  ): Promise<BotmuxSession[]> {
    return this.visibleSessionRecords(
      preloaded ?? (await this.dispatcher.getSessions()),
      organizationId,
      viewerId,
    );
  }

  async listAsksForOrg(
    organizationId?: string | null,
    viewerId?: string | null,
    preloaded?: BotmuxPendingAsk[],
  ): Promise<BotmuxPendingAsk[]> {
    const asks = preloaded ?? (await this.dispatcher.getPendingAsks());
    const ordinary = await this.visibleSessionRecords(
      asks.filter((ask) => !ask.permissionOwnerId),
      organizationId,
      viewerId,
    );
    const permissions = asks.filter(
      (ask) => ask.permissionOwnerId && ask.permissionOwnerId === viewerId,
    );
    if (
      !permissions.length ||
      !viewerId ||
      !organizationId ||
      !(await this.workspaceAccess.isOrgMember(viewerId, organizationId))
    ) {
      return ordinary;
    }
    const ids = permissions.flatMap((ask) => (ask.sessionId ? [ask.sessionId] : []));
    const turns = await this.toolPermissions.findRunningPermissionTurns(ids, viewerId, organizationId);
    const active = new Set(turns.map((turn) => turn.messageId));
    return [...ordinary, ...permissions.filter((ask) => ask.sessionId && active.has(ask.sessionId))];
  }

  async canReadTerminalSession(
    sessionId: string,
    organizationId?: string | null,
    viewerId?: string | null,
  ): Promise<boolean> {
    const live = (await this.dispatcher.getSessions()).find(
      (session) => session.sessionId === sessionId,
    );
    return (
      (await this.visibleSessionRecords([live ?? { sessionId }], organizationId, viewerId)).length >
      0
    );
  }
}
