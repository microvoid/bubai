import type { WorkspaceTurnUsageState } from '@bubx/bot-adapters/workshop';
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import {
  CHANNEL_READ_REPOSITORY,
  PRISMA_CLIENT,
} from '../../common/constants/injection-tokens.js';
import type { ChannelReadRepository } from '../channels/repositories/channel-read.repository.interface.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { ChannelsService } from '../channels/services/channels.service.js';

export interface BootstrapRuntimeProvider {
  syncBotmuxAndSeedDefaults(): Promise<void>;
  listParticipants(organizationId?: string | null): Promise<unknown[]>;
  listSessionsForOrg(organizationId?: string | null, viewerId?: string | null): Promise<unknown[]>;
  listAsksForOrg(organizationId?: string | null, viewerId?: string | null): Promise<unknown[]>;
  checkBotmuxHealth(): Promise<{ connected: boolean; authenticated: boolean; detail?: string }>;
  listActiveWorkingTurns(visibleChannelIds: Set<string>): unknown[];
}

@Injectable()
export class BootstrapService {
  private runtimeProvider: BootstrapRuntimeProvider | null = null;
  private turnUsageProvider:
    | ((organizationId: string | null, userId: string) => Promise<WorkspaceTurnUsageState>)
    | null = null;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(CHANNEL_READ_REPOSITORY) private readonly channelReadRepo: ChannelReadRepository,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly channelsService: ChannelsService,
  ) {}

  registerRuntimeProvider(provider: BootstrapRuntimeProvider): void {
    this.runtimeProvider = provider;
  }

  registerTurnUsageProvider(
    provider: (organizationId: string | null, userId: string) => Promise<WorkspaceTurnUsageState>,
  ): void {
    this.turnUsageProvider = provider;
  }

  async getStartup(userId: string, organizationId: string | null, channelId?: string) {
    const row = await this.channelAccess.channelForHistory(channelId, userId, organizationId);
    return {
      userId,
      organizationId,
      channel: row ? this.channelMapper.toChannelMetadata(row.channel, row.read) : null,
    };
  }

  async getBootstrap(params: {
    userId: string;
    authenticated: boolean;
    organizationId: string | null;
  }) {
    const { userId, authenticated, organizationId } = params;
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }

    if (this.runtimeProvider) {
      await this.runtimeProvider.syncBotmuxAndSeedDefaults();
    }

    const [initialSnapshot, participants, sessions, asks, botmuxStatus, groupRows, turnUsage] =
      await Promise.all([
        this.channelsService.listChannelsWithUnreadSnapshot(userId, organizationId),
        this.runtimeProvider
          ? this.runtimeProvider.listParticipants(organizationId)
          : Promise.resolve([]),
        this.runtimeProvider
          ? this.runtimeProvider.listSessionsForOrg(organizationId, userId)
          : Promise.resolve([]),
        this.runtimeProvider
          ? this.runtimeProvider.listAsksForOrg(organizationId, userId)
          : Promise.resolve([]),
        this.runtimeProvider
          ? this.runtimeProvider.checkBotmuxHealth()
          : Promise.resolve({ connected: false, authenticated: false }),
        this.channelReadRepo.listSidebarGroups(userId, organizationId),
        this.turnUsageProvider
          ? this.turnUsageProvider(organizationId, userId)
          : Promise.resolve(undefined),
      ]);

    let channelList = initialSnapshot.channels;
    if (organizationId && channelList.length === 0) {
      await this.channelsService.ensureOrgDefaultChannel(organizationId, userId);
      channelList = await this.channelsService.listChannelsWithUnread(userId, organizationId);
    }

    const visibleChannelIds = new Set(channelList.map((ch) => ch.id));
    const activeWorkingTurns = this.runtimeProvider
      ? this.runtimeProvider.listActiveWorkingTurns(visibleChannelIds)
      : [];

    return {
      channels: channelList,
      participants,
      sessions,
      asks,
      activeWorkingTurns,
      botmuxStatus,
      ...(turnUsage ? { plugins: { turnUsage } } : {}),
      sidebarGroups: groupRows.map((g) => ({ id: g.id, name: g.name })),
      auth: {
        required: this.config.authRequired,
        authenticated,
        userId,
        organizationId,
        locale: initialSnapshot.userLocale ?? null,
      },
    };
  }

  async getChannelDirectory(userId: string, orgId: string | null) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, orgId))) {
      throw new ForbiddenException('Forbidden');
    }
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        name: string;
        visibility: string;
        archived: boolean;
        owner: string | null;
        user: string | null;
        agent: string | null;
      }>
    >(Prisma.sql`
      SELECT
        c.id,
        c.name,
        c.visibility,
        c.archived,
        c.created_by_user_id AS "owner",
        cm.user_id AS "user",
        cm.agent_id AS "agent"
      FROM channels c
      LEFT JOIN channel_members cm ON cm.channel_id = c.id
      WHERE c.kind = 'channel'
        AND (
          (c.kind <> 'dm' AND c.visibility <> 'private')
          OR c.created_by_user_id = ${userId}
          OR EXISTS (
            SELECT 1 FROM channel_members m2
            WHERE m2.channel_id = c.id AND m2.user_id = ${userId}
          )
        )
        ${orgId ? Prisma.sql`AND c.organization_id = ${orgId}` : Prisma.sql`AND c.organization_id IS NULL`}
      ORDER BY c.created_at ASC, c.id ASC
    `);

    const directory = new Map<
      string,
      { id: string; name: string; visibility: string; archived: boolean; members: Set<string> }
    >();
    for (const row of rows) {
      const entry = directory.get(row.id) ?? {
        id: row.id,
        name: row.name,
        visibility: row.visibility,
        archived: row.archived,
        members: new Set<string>(),
      };
      if (row.owner) entry.members.add(`u:${row.owner}`);
      if (row.user) entry.members.add(`u:${row.user}`);
      if (row.agent) entry.members.add(`a:${row.agent}`);
      directory.set(row.id, entry);
    }

    const results = Array.from(directory.values()).flatMap(({ members, ...entry }) => {
      const joined = members.has(`u:${userId}`);
      return joined || (!entry.archived && entry.visibility === 'public')
        ? [{ ...entry, joined, memberCount: members.size }]
        : [];
    });
    return { channels: results };
  }
}
