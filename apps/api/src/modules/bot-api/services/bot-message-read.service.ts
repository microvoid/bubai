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
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';

@Injectable()
export class BotMessageReadService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    @Optional() private readonly authService?: AuthService,
  ) {}

  async getMessage(
    botAuth: BotAuthResult,
    messageId: string,
    query: { botId?: string } = {},
  ) {
    const trimmedId = messageId?.trim();
    if (!trimmedId || !UUID_REGEX.test(trimmedId)) {
      throw new BadRequestException('Invalid message ID');
    }

    const found = await this.prisma.message.findFirst({
      where: { id: trimmedId, deletedAt: null },
      include: { channel: true },
    });
    if (!found) {
      throw new NotFoundException('Message not found');
    }

    const ch = found.channel as unknown as ChannelRow;
    const msg = found as unknown as MessageRow;
    const rawBotId = query.botId?.trim();
    let botId: string | undefined;
    if (botAuth.method === 'bot-key') {
      if (!botAuth.botUserId) throw new UnauthorizedException('Unauthorized');
      if (rawBotId && rawBotId !== botAuth.botUserId) {
        throw new ForbiddenException('Forbidden: bot key does not match botId');
      }
      botId = botAuth.botUserId;
    } else {
      botId = rawBotId || botAuth.botUserId || undefined;
    }

    if (!botId || !(await this.channelAccess.isBotChannelMember(ch.id, botId))) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }

    let sender: string;
    let senderId: string;
    let role: 'human' | 'agent';
    if (msg.senderAgentId) {
      role = 'agent';
      senderId = msg.senderAgentId;
      const knownAgents = await this.dispatcher.listAgents(ch.organizationId);
      const matched = knownAgents.find((a) => a.id === msg.senderAgentId);
      sender = matched?.name || msg.senderAgentId;
    } else if (msg.senderUserId) {
      role = 'human';
      senderId = msg.senderUserId;
      const user = await this.prisma.user.findUnique({
        where: { id: msg.senderUserId },
        select: { id: true, name: true, email: true },
      });
      sender = user
        ? this.authService
          ? this.authService.resolveDisplayName(user.name, user.email)
          : (user.name || user.email || msg.senderUserId)
        : msg.senderUserId;
    } else {
      role = 'human';
      senderId = 'u-owner';
      sender = 'User';
    }

    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    const cardSummary = msg.card
      ? {
          title: msg.card.title,
          status: msg.card.status,
          ...(msg.card.summary ? { summary: msg.card.summary } : {}),
          ...(msg.card.startedAt ? { startedAt: msg.card.startedAt } : {}),
          ...(msg.card.finishedAt ? { finishedAt: msg.card.finishedAt } : {}),
        }
      : undefined;

    return {
      ok: true,
      message: {
        id: msg.id,
        channelId: msg.channelId,
        threadId: msg.threadId ?? null,
        replyToId: msg.replyToId ?? null,
        senderId,
        sender,
        role,
        content: msg.content,
        attachments,
        ...(cardSummary ? { card: cardSummary } : {}),
        ...(msg.adapterMeta ? { adapterMeta: msg.adapterMeta } : {}),
        createdAt: msg.createdAt.getTime(),
        ...(msg.updatedAt ? { updatedAt: msg.updatedAt.getTime() } : {}),
      },
    };
  }

  async getChannelMessages(
    botAuth: BotAuthResult,
    channelId: string,
    query: { botId?: string; threadId?: string; scope?: string; before?: string; limit?: string },
  ) {
    const requestedBotId = query.botId?.trim() || botAuth.botUserId;
    const channel = await this.prisma.channel.findUnique({ where: { id: channelId } });
    if (!channel) throw new NotFoundException('Channel not found');
    const botId = botAuth.method === 'bot-key' ? botAuth.botUserId : requestedBotId;
    if (
      botAuth.method === 'bot-key' ||
      channel.visibility === 'private' ||
      (this.config.authRequired && botId)
    ) {
      if (!botId || !(await this.channelAccess.isBotChannelMember(channelId, botId))) {
        throw new ForbiddenException('Forbidden: agent is not a member of this channel');
      }
    }

    const rawScope = query.scope?.trim() || 'current';
    if (rawScope !== 'current' && rawScope !== 'ambient' && rawScope !== 'channel') {
      throw new BadRequestException('scope must be one of current, ambient, or channel');
    }
    const scope = rawScope as 'current' | 'ambient' | 'channel';
    const threadId = query.threadId?.trim() || null;
    const limit = Math.min(Math.max(Number(query.limit || 30), 1), 100);

    let beforeDate: Date | undefined;
    const rawBefore = query.before?.trim();
    if (rawBefore) {
      if (UUID_REGEX.test(rawBefore)) {
        const cursorRow = await this.prisma.message.findFirst({
          where: { id: rawBefore, channelId, deletedAt: null },
          select: { createdAt: true },
        });
        if (!cursorRow) {
          return { channelId, threadId, scope, messages: [] };
        }
        beforeDate = cursorRow.createdAt;
      } else if (/^\d+$/.test(rawBefore)) {
        beforeDate = new Date(Number(rawBefore));
      } else {
        const parsed = Date.parse(rawBefore);
        if (!Number.isFinite(parsed)) {
          throw new BadRequestException('Invalid before cursor');
        }
        beforeDate = new Date(parsed);
      }
    }

    let where: Prisma.MessageWhereInput;
    if (scope === 'channel') {
      where = {
        channelId,
        deletedAt: null,
        threadId: null,
        ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
      };
    } else if (scope === 'ambient') {
      let anchorDate: Date | undefined;
      if (threadId) {
        const root = (await this.prisma.message.findFirst({
          where: { id: threadId, channelId, deletedAt: null },
        })) as unknown as MessageRow | null;
        const origin = root?.agentRequestId
          ? ((await this.prisma.message.findFirst({
              where: { id: root.agentRequestId, channelId, deletedAt: null },
            })) as unknown as MessageRow | null)
          : null;
        anchorDate = (origin ?? root)?.createdAt;
      }
      const upperBound =
        anchorDate && beforeDate
          ? new Date(Math.min(anchorDate.getTime(), beforeDate.getTime()))
          : (anchorDate ?? beforeDate);
      where = {
        channelId,
        deletedAt: null,
        threadId: null,
        ...(upperBound ? { createdAt: { lt: upperBound } } : {}),
      };
    } else {
      where = threadId
        ? {
            channelId,
            deletedAt: null,
            OR: [{ threadId }, { id: threadId }],
            ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
          }
        : {
            channelId,
            deletedAt: null,
            threadId: null,
            ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
          };
    }

    const fetchTake = Math.min(limit * 3, 300);
    const rawRows = (await this.prisma.message.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: fetchTake,
    })) as unknown as MessageRow[];

    const cleanRows = rawRows
      .filter((row) => row.card?.status !== 'running' && !ConversationHistoryPolicy.isConversationNoiseRow(row))
      .slice(0, limit)
      .reverse();

    const userIds = [
      ...new Set(
        cleanRows.map((r) => r.senderUserId).filter((id): id is string => Boolean(id)),
      ),
    ];
    const topLevelIds = cleanRows.filter((r) => !r.threadId).map((r) => r.id);
    const hasAgentRows = cleanRows.some((r) => Boolean(r.senderAgentId));
    const [users, knownAgents, replyGroups] = await Promise.all([
      userIds.length > 0
        ? this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true, email: true },
          })
        : Promise.resolve([]),
      hasAgentRows ? this.dispatcher.listAgents(channel.organizationId) : Promise.resolve([]),
      topLevelIds.length > 0 && typeof this.prisma.message.groupBy === 'function'
        ? this.prisma.message.groupBy({
            by: ['threadId'],
            where: { channelId, deletedAt: null, threadId: { in: topLevelIds } },
            _count: { _all: true },
          })
        : Promise.resolve([]),
    ]);
    const userNameMap = new Map(
      users.map((u) => [
        u.id,
        this.authService ? this.authService.resolveDisplayName(u.name, u.email) : (u.name || u.email || u.id),
      ]),
    );
    const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));
    const replyCountMap = new Map<string, number>();
    for (const grp of replyGroups) {
      if (grp.threadId) replyCountMap.set(grp.threadId, grp._count._all);
    }

    return {
      channelId,
      threadId,
      scope,
      messages: cleanRows.map((r) => ({
        ...this.messageMapper.formatMessageRow(r, replyCountMap.get(r.id) ?? 0),
        senderName: r.senderAgentId
          ? botNameMap.get(r.senderAgentId) || r.senderAgentId
          : userNameMap.get(r.senderUserId || '') || r.senderUserId || 'User',
      })),
    };
  }
}
