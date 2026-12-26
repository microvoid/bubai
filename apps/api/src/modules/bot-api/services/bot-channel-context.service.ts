import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { AuthService, type BotAuthResult } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { ConversationHistoryPolicy } from '../../agents/policies/conversation-history.policy.js';
import { ChannelSharedContextService } from '../../agents/services/channel-shared-context.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper, type MessageDisplayRow } from '../../messages/mappers/message.mapper.js';

const NO_REPLY_SENTINEL = '[[NO_REPLY]]';

function escapeLikePattern(raw: string): string {
  return `%${raw.replace(/[\\%_]/g, '\\$&')}%`;
}

function previewText(raw: string, maxChars = 160): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(16, maxChars - 1))}…`;
}

@Injectable()
export class BotChannelContextService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly sharedContext: ChannelSharedContextService,
    @Optional() private readonly authService?: AuthService,
  ) {}

  private async authorizeBotChannel(
    botAuth: BotAuthResult,
    channelId: string,
    rawBotId?: string,
  ): Promise<{ channel: ChannelRow; botId: string }> {
    const trimmedChannelId = channelId?.trim();
    if (!trimmedChannelId || !UUID_REGEX.test(trimmedChannelId)) {
      throw new BadRequestException('Invalid channel ID');
    }
    const channel = (await this.prisma.channel.findUnique({
      where: { id: trimmedChannelId },
    })) as unknown as ChannelRow | null;
    if (!channel) {
      throw new NotFoundException('Channel not found');
    }

    const requestedBotId = rawBotId?.trim();
    let botId: string | undefined;
    if (botAuth.method === 'bot-key') {
      if (!botAuth.botUserId) throw new UnauthorizedException('Unauthorized');
      if (requestedBotId && requestedBotId !== botAuth.botUserId) {
        throw new ForbiddenException('Forbidden: bot key does not match botId');
      }
      botId = botAuth.botUserId;
    } else {
      botId = requestedBotId || botAuth.botUserId || undefined;
    }

    if (
      botAuth.method === 'bot-key' ||
      channel.visibility === 'private' ||
      this.config.authRequired ||
      Boolean(botId)
    ) {
      if (!botId || !(await this.channelAccess.isBotChannelMember(channel.id, botId))) {
        throw new ForbiddenException('Forbidden: agent is not a member of this channel');
      }
    }

    return { channel, botId: botId || '' };
  }

  private async loadSenderMaps(channel: ChannelRow, rows: readonly MessageRow[]) {
    const userIds = [
      ...new Set(
        rows
          .map((r) => r.senderUserId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    ];
    const hasAgentRows = rows.some((r) => Boolean(r.senderAgentId));
    const [users, knownAgents] = await Promise.all([
      userIds.length > 0
        ? this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true, email: true },
          })
        : Promise.resolve([]),
      hasAgentRows ? this.dispatcher.listAgents(channel.organizationId) : Promise.resolve([]),
    ]);
    const userNameMap = new Map(
      users.map((u) => [
        u.id,
        this.authService
          ? this.authService.resolveDisplayName(u.name, u.email)
          : (u.name || u.email || u.id),
      ]),
    );
    const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));
    return { userNameMap, botNameMap };
  }

  private resolveSenderName(
    row: MessageRow,
    botNameMap: Map<string, string>,
    userNameMap: Map<string, string>,
  ): string {
    return row.senderAgentId
      ? botNameMap.get(row.senderAgentId) || row.senderAgentId
      : userNameMap.get(row.senderUserId || '') || row.senderUserId || 'User';
  }

  async searchChannelMessages(
    botAuth: BotAuthResult,
    channelId: string,
    query: {
      q?: string;
      botId?: string;
      threadId?: string;
      sender?: string;
      hasAttachments?: string;
      limit?: string;
    },
  ) {
    const { channel } = await this.authorizeBotChannel(botAuth, channelId, query.botId);
    const q = query.q?.trim() ?? '';
    const senderFilter = query.sender?.trim().toLowerCase() || '';
    const hasAttachmentsOnly =
      query.hasAttachments === '1' || query.hasAttachments === 'true';
    if (!q && !senderFilter && !hasAttachmentsOnly) {
      throw new BadRequestException('Search query q, sender, or hasAttachments is required');
    }
    const threadId = query.threadId?.trim() || undefined;
    if (threadId && !UUID_REGEX.test(threadId)) {
      throw new BadRequestException('Invalid threadId');
    }
    const limit = Math.min(Math.max(Number(query.limit || 20), 1), 50);
    const fetchLimit = Math.min(limit * 4, 150);

    const pattern = q ? escapeLikePattern(q) : null;
    const rawRows = await this.prisma.$queryRaw<MessageDisplayRow[]>(Prisma.sql`
      SELECT
        id,
        channel_id AS "channelId",
        thread_id AS "threadId",
        reply_to_id AS "replyToId",
        sender_user_id AS "senderUserId",
        sender_agent_id AS "senderAgentId",
        content,
        card,
        attachments,
        botmux_session_id AS "botmuxSessionId",
        adapter_meta AS "adapterMeta",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM messages
      WHERE deleted_at IS NULL
        AND channel_id = ${channel.id}::uuid
        ${pattern ? Prisma.sql`AND content ILIKE ${pattern} ESCAPE '\\'` : Prisma.empty}
        ${threadId ? Prisma.sql`AND (thread_id = ${threadId}::uuid OR id = ${threadId}::uuid)` : Prisma.empty}
      ORDER BY created_at DESC, id DESC
      LIMIT ${fetchLimit}
    `);

    const cleanRows = (rawRows as unknown as MessageRow[]).filter((row) => {
      if (row.card?.status === 'running') return false;
      if (ConversationHistoryPolicy.isConversationNoiseRow(row)) return false;
      if (row.content.trim() === NO_REPLY_SENTINEL && !(Array.isArray(row.attachments) && row.attachments.length > 0)) {
        return false;
      }
      if (hasAttachmentsOnly && !(Array.isArray(row.attachments) && row.attachments.length > 0)) {
        return false;
      }
      return true;
    });

    const { userNameMap, botNameMap } = await this.loadSenderMaps(channel, cleanRows);
    const filtered = cleanRows
      .map((row) => ({
        row,
        senderName: this.resolveSenderName(row, botNameMap, userNameMap),
      }))
      .filter(({ row, senderName }) => {
        if (!senderFilter) return true;
        const senderId = (row.senderAgentId || row.senderUserId || '').toLowerCase();
        return senderName.toLowerCase().includes(senderFilter) || senderId.includes(senderFilter);
      })
      .slice(0, limit);

    return {
      ok: true,
      channelId: channel.id,
      query: q,
      results: filtered.map(({ row, senderName }) => ({
        ...this.messageMapper.formatMessageRow(row),
        senderName,
      })),
    };
  }

  async listChannelThreads(
    botAuth: BotAuthResult,
    channelId: string,
    query: { botId?: string; limit?: string },
  ) {
    const { channel } = await this.authorizeBotChannel(botAuth, channelId, query.botId);
    const limit = Math.min(Math.max(Number(query.limit || 20), 1), 50);

    const recentThreads = await this.prisma.$queryRaw<
      Array<{ threadId: string; replyCount: number | bigint; lastActiveAt: Date }>
    >(Prisma.sql`
      SELECT
        thread_id AS "threadId",
        COUNT(*)::int AS "replyCount",
        MAX(COALESCE(updated_at, created_at)) AS "lastActiveAt"
      FROM messages
      WHERE channel_id = ${channel.id}::uuid
        AND thread_id IS NOT NULL
        AND deleted_at IS NULL
      GROUP BY thread_id
      ORDER BY MAX(COALESCE(updated_at, created_at)) DESC
      LIMIT ${Math.min(limit * 2, 100)}
    `);

    if (recentThreads.length === 0) {
      return { ok: true, channelId: channel.id, threads: [] };
    }

    const candidateRootIds = recentThreads.map((t) => t.threadId);
    const rootRows = (await this.prisma.message.findMany({
      where: {
        channelId: channel.id,
        id: { in: candidateRootIds },
        deletedAt: null,
      },
    })) as unknown as MessageRow[];
    const rootById = new Map(rootRows.map((r) => [r.id, r]));

    const visibleRootRows = candidateRootIds
      .map((id) => rootById.get(id))
      .filter((r): r is MessageRow => Boolean(r))
      .filter((r) => !ConversationHistoryPolicy.isIsolatedBridgeThread(r));

    if (visibleRootRows.length === 0) {
      return { ok: true, channelId: channel.id, threads: [] };
    }

    const knownAgents = await this.dispatcher.listAgents(channel.organizationId);
    const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));
    const [{ userNameMap }, digests] = await Promise.all([
      this.loadSenderMaps(channel, visibleRootRows),
      this.sharedContext.buildThreadBranchDigests({
        channelId: channel.id,
        threadRootIds: visibleRootRows.map((r) => r.id),
        botNameMap,
      }),
    ]);

    const threads = visibleRootRows
      .map((root) => {
        const digest = digests.get(root.id);
        if (!digest || digest.replyCount === 0) return null;
        return {
          threadId: root.id,
          rootSender: this.resolveSenderName(root, botNameMap, userNameMap),
          rootSenderRole: root.senderAgentId ? ('agent' as const) : ('human' as const),
          rootPreview: previewText(root.content || '(attachment)', 160),
          replyCount: digest.replyCount,
          lastActiveAt: digest.lastActiveAt,
          ...(digest.lastSender ? { lastSender: digest.lastSender } : {}),
          ...(digest.summary ? { summary: digest.summary } : {}),
          ...(digest.attachmentCount > 0 ? { attachmentCount: digest.attachmentCount } : {}),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .slice(0, limit);

    return {
      ok: true,
      channelId: channel.id,
      threads,
    };
  }

  async getChannelPins(
    botAuth: BotAuthResult,
    channelId: string,
    query: { botId?: string; limit?: string },
  ) {
    const { channel } = await this.authorizeBotChannel(botAuth, channelId, query.botId);
    const limit = Math.min(Math.max(Number(query.limit || 20), 1), 50);

    const pinRows = await this.prisma.messagePin.findMany({
      where: { channelId: channel.id },
      orderBy: { pinnedAt: 'desc' },
      take: limit,
    });
    if (pinRows.length === 0) {
      return { ok: true, channelId: channel.id, pins: [] };
    }

    const msgRows = (await this.prisma.message.findMany({
      where: {
        channelId: channel.id,
        id: { in: pinRows.map((p) => p.messageId) },
        deletedAt: null,
      },
    })) as unknown as MessageRow[];
    const msgById = new Map(msgRows.map((m) => [m.id, m]));
    const orderedMsgs = pinRows
      .map((p) => msgById.get(p.messageId))
      .filter((m): m is MessageRow => Boolean(m))
      .filter(
        (m) =>
          m.card?.status !== 'running' &&
          !ConversationHistoryPolicy.isConversationNoiseRow(m),
      );
    const { userNameMap, botNameMap } = await this.loadSenderMaps(channel, orderedMsgs);

    return {
      ok: true,
      channelId: channel.id,
      pins: orderedMsgs.map((m) => ({
        id: m.id,
        sender: this.resolveSenderName(m, botNameMap, userNameMap),
        ...(m.senderAgentId || m.senderUserId ? { senderId: m.senderAgentId || m.senderUserId || undefined } : {}),
        role: m.senderAgentId ? ('agent' as const) : ('human' as const),
        content: m.content,
        createdAt: m.createdAt.getTime(),
        ...(m.threadId ? { threadId: m.threadId } : {}),
      })),
    };
  }

  async getChannelCanvas(
    botAuth: BotAuthResult,
    channelId: string,
    query: { botId?: string },
  ) {
    const { channel } = await this.authorizeBotChannel(botAuth, channelId, query.botId);
    const stored = await this.prisma.channelCanvas.findUnique({
      where: { channelId: channel.id },
    });
    return {
      ok: true,
      channelId: channel.id,
      content: stored?.content ?? '',
      revision: stored?.revision ?? 0,
    };
  }
}
