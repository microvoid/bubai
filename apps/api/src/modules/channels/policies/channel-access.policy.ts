import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChannelReadRecord, type ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';

@Injectable()
export class ChannelAccessPolicy {
  static readonly BOT_MEMBER_CACHE_TTL_MS = 15_000;
  private static readonly BOT_MEMBER_CACHE_MAX_ENTRIES = 2_000;

  private readonly botMemberCache = new Map<string, { value: boolean; expiresAt: number }>();
  private readonly channelMembershipReqCache = new Map<string, { value: boolean; expiresAt: number }>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
  ) {}

  get isAuthRequired(): boolean {
    return this.config.authRequired;
  }

  channelOrgWhere(organizationId?: string | null): Prisma.ChannelWhereInput {
    if (this.config.authRequired) {
      return { organizationId: organizationId ?? null };
    }
    if (!organizationId) {
      return {};
    }
    return { OR: [{ organizationId }, { organizationId: null }] };
  }

  channelAccessSql(userId?: string | null, tableAlias = 'c'): Prisma.Sql {
    const col = (name: string) => Prisma.raw(`${tableAlias}.${name}`);
    if (!userId) {
      return Prisma.sql`(${col('kind')} NOT IN ('dm', 'bridge') AND ${col('visibility')} <> 'private')`;
    }
    return Prisma.sql`(
      ${col('kind')} <> 'bridge'
      AND (
        (${col('kind')} <> 'dm' AND ${col('visibility')} <> 'private')
        OR ${col('created_by_user_id')} = ${userId}
        OR EXISTS (
          SELECT 1 FROM channel_members cm
          WHERE cm.channel_id = ${col('id')} AND cm.user_id = ${userId}
        )
        OR (${col('kind')} = 'dm' AND ('u:' || ${userId}) = ANY(string_to_array(${col('dm_key')}, '|')))
      )
    )`;
  }

  async canReadChannel(
    channel: ChannelRow,
    userId?: string | null,
    opts?: { verifiedOrgId?: string | null },
  ): Promise<boolean> {
    const orgAlreadyVerified =
      Boolean(opts?.verifiedOrgId) && opts!.verifiedOrgId === channel.organizationId;
    if (channel.kind !== 'dm' && channel.kind !== 'bridge' && channel.visibility !== 'private') {
      if (!this.config.authRequired) return true;
      if (!userId || !channel.organizationId) return false;
      if (orgAlreadyVerified) return true;
      return await this.workspaceAccess.isOrgMember(userId, channel.organizationId);
    }
    if (!userId) return false;
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM channels
      WHERE id = ${channel.id}::uuid
        AND (
          (kind NOT IN ('dm', 'bridge') AND visibility <> 'private')
          OR created_by_user_id = ${userId}
          OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = channels.id AND cm.user_id = ${userId})
          OR (kind = 'dm' AND ('u:' || ${userId}) = ANY(string_to_array(dm_key, '|')))
        )
      LIMIT 1
    `);
    return (
      rows.length > 0 &&
      (!this.config.authRequired ||
        (Boolean(channel.organizationId) &&
          (orgAlreadyVerified ||
            (await this.workspaceAccess.isOrgMember(userId, channel.organizationId)))))
    );
  }

  channelBelongsToOrg(
    channel: { organizationId: string | null },
    organizationId?: string | null,
  ): boolean {
    if (this.config.authRequired) return channel.organizationId === (organizationId ?? null);
    if (!organizationId) return true;
    return !channel.organizationId || channel.organizationId === organizationId;
  }

  async canActInChannel(
    channel: ChannelRow,
    userId?: string | null,
    opts?: { verifiedOrgId?: string | null },
  ): Promise<boolean> {
    if (!(await this.canReadChannel(channel, userId, opts))) return false;
    if (channel.kind === 'dm') return true;
    if (!userId) return false;
    if (channel.createdByUserId && channel.createdByUserId === userId) return true;
    if (!this.config.authRequired && !channel.createdByUserId) return true;
    const member = await this.prisma.channelMember.findFirst({
      where: { channelId: channel.id, userId },
      select: { id: true },
    });
    return Boolean(member);
  }

  async getChannelOrgId(channelId: string): Promise<string | null> {
    if (!UUID_REGEX.test(channelId)) return null;
    const row = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { organizationId: true },
    });
    return row?.organizationId ?? null;
  }

  requiresAgentMembership(channel: Pick<ChannelRow, 'kind' | 'visibility'>): boolean {
    return (
      this.config.authRequired ||
      channel.kind === 'dm' ||
      channel.kind === 'bridge' ||
      channel.visibility === 'private'
    );
  }

  async channelRequiresAgentMembership(channelId: string): Promise<boolean> {
    if (this.config.authRequired) return true;
    const now = Date.now();
    const cached = this.channelMembershipReqCache.get(channelId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    if (cached) this.channelMembershipReqCache.delete(channelId);
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { kind: true, visibility: true },
    });
    const required = !channel || this.requiresAgentMembership(channel);
    if (channel) {
      if (this.channelMembershipReqCache.size >= ChannelAccessPolicy.BOT_MEMBER_CACHE_MAX_ENTRIES) {
        const oldest = this.channelMembershipReqCache.keys().next().value;
        if (oldest) this.channelMembershipReqCache.delete(oldest);
      }
      this.channelMembershipReqCache.set(channelId, {
        value: required,
        expiresAt: now + ChannelAccessPolicy.BOT_MEMBER_CACHE_TTL_MS,
      });
    }
    return required;
  }

  async isBotChannelMember(channelId: string, botId: string): Promise<boolean> {
    const cacheKey = `${channelId}\0${botId}`;
    const now = Date.now();
    const cached = this.botMemberCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    if (cached) this.botMemberCache.delete(cacheKey);
    const row = await this.prisma.channelMember.findFirst({
      where: { channelId, agentId: botId },
      select: { id: true },
    });
    const isMember = Boolean(row);
    if (this.botMemberCache.size >= ChannelAccessPolicy.BOT_MEMBER_CACHE_MAX_ENTRIES) {
      const oldest = this.botMemberCache.keys().next().value;
      if (oldest) this.botMemberCache.delete(oldest);
    }
    this.botMemberCache.set(cacheKey, {
      value: isMember,
      expiresAt: now + ChannelAccessPolicy.BOT_MEMBER_CACHE_TTL_MS,
    });
    return isMember;
  }

  invalidateBotChannelMember(channelId: string, botId?: string): void {
    if (botId) {
      this.botMemberCache.delete(`${channelId}\0${botId}`);
      return;
    }
    const prefix = `${channelId}\0`;
    for (const key of this.botMemberCache.keys()) {
      if (key.startsWith(prefix)) {
        this.botMemberCache.delete(key);
      }
    }
  }

  invalidateChannel(channelId: string): void {
    this.channelMembershipReqCache.delete(channelId);
    this.invalidateBotChannelMember(channelId);
  }

  clearBotChannelMemberCache(): void {
    this.botMemberCache.clear();
    this.channelMembershipReqCache.clear();
  }

  async channelForHistory(
    channelId: string | undefined,
    userId: string,
    organizationId: string | null,
    directoryPreview = false,
    preloadedChannel?: ChannelRow | null,
    opts?: { verifiedOrgId?: string | null },
  ): Promise<{ channel: ChannelRow; read: ChannelReadRecord | null } | null> {
    if (!channelId || !UUID_REGEX.test(channelId) || (this.config.authRequired && !organizationId)) {
      return null;
    }
    let row: { channel: ChannelRow; read: ChannelReadRecord | null } | undefined;
    if (preloadedChannel && preloadedChannel.id === channelId) {
      if (!this.channelBelongsToOrg(preloadedChannel, organizationId)) return null;
      const orgAlreadyVerified =
        Boolean(opts?.verifiedOrgId) && opts!.verifiedOrgId === organizationId;
      const [readRow, orgOk] = await Promise.all([
        this.prisma.channelRead.findUnique({
          where: { channelId_userId: { channelId, userId } },
        }),
        organizationId && !orgAlreadyVerified
          ? this.workspaceAccess.isOrgMember(userId, organizationId)
          : Promise.resolve(true),
      ]);
      if (!orgOk) return null;
      row = {
        channel: preloadedChannel,
        read: readRow ?? null,
      };
    } else {
      const rawRows = await this.prisma.$queryRaw<
        Array<{
          id: string;
          name: string;
          topic: string;
          ttlSeconds: number | null;
          expiresAt: Date | null;
          visibility: string;
          kind: string;
          replyMode: string;
          maxAgentMentionHops: number | null;
          archived: boolean;
          autoTitleStatus: string;
          dmKey: string | null;
          organizationId: string | null;
          createdByUserId: string | null;
          createdAt: Date;
          readChannelId: string | null;
          readUserId: string | null;
          readLastReadAt: Date | null;
          readMuted: boolean | null;
          readHidden: boolean | null;
          readMarkedUnread: boolean | null;
          readPinned: boolean | null;
          readStarred: boolean | null;
          readGroupId: string | null;
        }>
      >(Prisma.sql`
        SELECT
          c.id, c.name, c.topic,
          c.ttl_seconds AS "ttlSeconds",
          c.expires_at AS "expiresAt",
          c.visibility, c.kind,
          c.reply_mode AS "replyMode",
          c.max_agent_mention_hops AS "maxAgentMentionHops",
          c.archived,
          c.auto_title_status AS "autoTitleStatus",
          c.dm_key AS "dmKey",
          c.organization_id AS "organizationId",
          c.created_by_user_id AS "createdByUserId",
          c.created_at AS "createdAt",
          cr.channel_id AS "readChannelId",
          cr.user_id AS "readUserId",
          cr.last_read_at AS "readLastReadAt",
          cr.muted AS "readMuted",
          cr.hidden AS "readHidden",
          cr.marked_unread AS "readMarkedUnread",
          cr.pinned AS "readPinned",
          cr.starred AS "readStarred",
          cr.group_id AS "readGroupId"
        FROM channels c
        LEFT JOIN channel_reads cr ON cr.channel_id = c.id AND cr.user_id = ${userId}
        WHERE c.id = ${channelId}::uuid
          AND (
            (c.kind NOT IN ('dm', 'bridge') AND c.visibility <> 'private')
            OR c.created_by_user_id = ${userId}
            OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ${userId})
            OR (c.kind = 'dm' AND ('u:' || ${userId}) = ANY(string_to_array(c.dm_key, '|')))
          )
          ${
            organizationId
              ? Prisma.sql`AND EXISTS (
                  SELECT 1 FROM "member" m WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId}
                )`
              : Prisma.empty
          }
        LIMIT 1
      `);
      const r = rawRows[0];
      if (!r) return null;
      row = {
        channel: {
          id: r.id,
          name: r.name,
          topic: r.topic,
          ttlSeconds: r.ttlSeconds,
          expiresAt: r.expiresAt,
          visibility: r.visibility,
          kind: r.kind,
          replyMode: r.replyMode,
          maxAgentMentionHops: r.maxAgentMentionHops,
          archived: r.archived,
          autoTitleStatus: r.autoTitleStatus,
          dmKey: r.dmKey,
          organizationId: r.organizationId,
          createdByUserId: r.createdByUserId,
          createdAt: r.createdAt,
        },
        read: r.readChannelId
          ? {
              channelId: r.readChannelId,
              userId: r.readUserId!,
              lastReadAt: r.readLastReadAt!,
              muted: Boolean(r.readMuted),
              hidden: Boolean(r.readHidden),
              markedUnread: Boolean(r.readMarkedUnread),
              pinned: Boolean(r.readPinned),
              starred: Boolean(r.readStarred),
              groupId: r.readGroupId,
            }
          : null,
      };
      if (!this.channelBelongsToOrg(row.channel, organizationId)) return null;
    }

    const openPreview =
      directoryPreview && row.channel.kind === 'channel' && row.channel.visibility !== 'private';
    if (row.read?.hidden && !openPreview) return null;
    if (openPreview && row.channel.archived && row.channel.createdByUserId !== userId) {
      const member = await this.prisma.channelMember.findFirst({
        where: { channelId, userId },
        select: { id: true },
      });
      if (!member) return null;
    }
    return row;
  }
}
