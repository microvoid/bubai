import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  botmuxBindings,
  channels,
  eq,
  inArray,
  messages,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import type { BotmuxPendingAsk, BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { ToolPermissionTurnsService } from '../../agents/services/tool-permission-turns.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';

@Injectable()
export class SessionAccessPolicy {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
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
    const visible = sql<boolean>`coalesce(${and(
      organizationId ? eq(channels.organizationId, organizationId) : undefined,
      this.channelAccess.channelAccessCondition(viewerId),
    )}, false)`;
    const [bindings, records] = await Promise.all([
      this.db
        .selectDistinct({ sessionId: botmuxBindings.sessionId, visible })
        .from(botmuxBindings)
        .innerJoin(channels, eq(channels.id, botmuxBindings.channelId))
        .where(inArray(botmuxBindings.sessionId, sessionIds)),
      this.db
        .selectDistinct({ sessionId: messages.botmuxSessionId, visible })
        .from(messages)
        .innerJoin(channels, eq(channels.id, messages.channelId))
        .where(inArray(messages.botmuxSessionId, sessionIds)),
    ]);
    for (const row of [...bindings, ...records]) {
      if (row.sessionId) {
        access.set(row.sessionId, (access.get(row.sessionId) ?? true) && row.visible);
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
