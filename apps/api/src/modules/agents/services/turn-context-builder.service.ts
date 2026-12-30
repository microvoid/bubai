import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import { isDownloadableUploadAttachment } from '@bubx/bot-adapters/transports/gateway';
import { AuthService } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import {
  TurnHistoryMapper,
  type BuiltTurnAttachment,
  type BuiltTurnHistoryMeta,
  type BuiltTurnReplyTo,
} from '../mappers/turn-history.mapper.js';
import {
  ConversationHistoryPolicy,
  type ScopedHistoryRow,
} from '../policies/conversation-history.policy.js';
import {
  ChannelSharedContextService,
  type ChannelSharedContext,
} from './channel-shared-context.service.js';
import { TurnStateService } from './turn-state.service.js';

export type { BuiltTurnAttachment, BuiltTurnHistoryMeta, BuiltTurnReplyTo, ChannelSharedContext };

export interface BuiltTurnContext {
  senderId: string;
  senderName: string;
  request: MessageRow;
  replyTo?: BuiltTurnReplyTo;
  triggerAttachments: BuiltTurnAttachment[];
  attachmentSourceId: string | null;
  attachmentNote: string;
  historyMessages: BuzzTurnContext['messages'];
  historyMeta?: BuiltTurnHistoryMeta;
  channelContext?: ChannelSharedContext;
}

const MAX_TRIGGER_ATTACHMENTS = 8;

@Injectable()
export class TurnContextBuilderService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly authService: AuthService,
    @Optional() private readonly turnState?: TurnStateService,
    @Optional() private readonly sharedContext?: ChannelSharedContextService,
  ) {}

  async buildContext(params: {
    channelId: string;
    threadId?: string;
    saved: MessageRow;
    trimmed: string;
    attachments: MessageAttachment[];
    knownAgents: ResolvedAgent[];
    targets: ResolvedAgent[];
  }): Promise<BuiltTurnContext> {
    const { channelId, threadId, saved, trimmed, attachments, knownAgents, targets } = params;
    const hasFiles = attachments.length > 0;
    const senderAgentId = saved.senderAgentId ?? null;
    const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));

    const [loaded, replyToRow] = await Promise.all([
      this.loadRawHistory({ channelId, threadId, excludeMessageId: saved.id }),
      saved.replyToId
        ? ((this.prisma.message.findFirst({
            where: { id: saved.replyToId, channelId, deletedAt: null },
          }) as Promise<unknown>) as Promise<MessageRow | null>)
        : Promise.resolve(null),
    ]);

    const userNameMap = await this.loadUserNameMap([
      ...loaded.scopedRawHistoryRows.map((entry) => entry.row),
      replyToRow,
      saved,
    ]);
    const { senderId, senderName } = await this.resolveSender(
      senderAgentId,
      saved.senderUserId,
      botNameMap,
      userNameMap,
    );

    const replyTo = replyToRow
      ? TurnHistoryMapper.buildReplyTo({
          replyToRow,
          botNameMap,
          userNameMap,
          contentLookupRows: [
            ...loaded.scopedRawHistoryRows.map((entry) => entry.row),
            ...loaded.historyRowsDesc,
          ],
        })
      : undefined;

    const request = ConversationHistoryPolicy.resolveBareMentionRequest({
      saved,
      trimmed,
      hasFiles,
      hasReplyTo: Boolean(replyToRow),
      threadId,
      targets,
      historyRowsDesc: loaded.historyRowsDesc,
      threadRootRow: loaded.threadRootRow,
    });
    const inheritedAttachments =
      !hasFiles && request.id !== saved.id && request.attachments?.length ? request.attachments : [];
    const threadRootAttachments =
      loaded.threadRootRow &&
      loaded.threadRootRow.id !== saved.id &&
      Array.isArray(loaded.threadRootRow.attachments) &&
      loaded.threadRootRow.attachments.length > 0
        ? loaded.threadRootRow.attachments
        : [];

    const priorityGroups: Array<{ sourceMessageId: string; attachments: readonly BuiltTurnAttachment[] }> = [
      { sourceMessageId: saved.id, attachments },
      ...(replyToRow && replyTo?.attachments?.length
        ? [{ sourceMessageId: replyToRow.id, attachments: replyTo.attachments }]
        : []),
      ...(inheritedAttachments.length ? [{ sourceMessageId: request.id, attachments: inheritedAttachments }] : []),
      ...(threadRootAttachments.length && loaded.threadRootRow
        ? [{ sourceMessageId: loaded.threadRootRow.id, attachments: threadRootAttachments }]
        : []),
    ];
    const triggerAttachments = await this.mergeContextAttachments({
      channelId,
      threadId: threadId ?? null,
      saved,
      priorityGroups,
    });
    const attachmentSourceId = inheritedAttachments.some((att) => isDownloadableUploadAttachment(att))
      ? request.id
      : null;
    const attachmentNote = triggerAttachments.length
      ? `\n\n[附件]\n${triggerAttachments.map((a) => `- ${a.name} (${a.mimeType}, http://localhost:${this.config.port}${a.url})`).join('\n')}`
      : '';

    const [historyMessages, channelContext] = await Promise.all([
      this.formatHistoryMessages({
        channelId,
        threadId: threadId ?? null,
        scopedRawHistoryRows: loaded.scopedRawHistoryRows,
        extraContentRows: loaded.historyRowsDesc,
        botNameMap,
        userNameMap,
        excludeMessageId: saved.id,
      }),
      this.sharedContext
        ? this.sharedContext.buildChannelContext({ channelId, botNameMap, knownAgents })
        : Promise.resolve(undefined),
    ]);

    return {
      senderId,
      senderName,
      request,
      ...(replyTo ? { replyTo } : {}),
      triggerAttachments,
      attachmentSourceId,
      attachmentNote,
      historyMessages,
      ...(loaded.historyMeta ? { historyMeta: loaded.historyMeta } : {}),
      ...(channelContext ? { channelContext } : {}),
    };
  }

  async buildHistoryForTurn(params: {
    channelId: string;
    threadId?: string | null;
    excludeMessageId?: string;
    excludeTurnId?: string;
    knownAgents?: ResolvedAgent[];
  }): Promise<BuzzTurnContext['messages']> {
    const { channelId, excludeMessageId, excludeTurnId, knownAgents = [] } = params;
    const threadId = params.threadId ?? undefined;
    const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));

    const loaded = await this.loadRawHistory({ channelId, threadId, excludeMessageId, excludeTurnId });
    const userNameMap = await this.loadUserNameMap(
      loaded.scopedRawHistoryRows.map((entry) => entry.row),
    );

    return this.formatHistoryMessages({
      channelId,
      threadId: threadId ?? null,
      scopedRawHistoryRows: loaded.scopedRawHistoryRows,
      extraContentRows: loaded.historyRowsDesc,
      botNameMap,
      userNameMap,
      excludeMessageId,
      excludeTurnId,
    });
  }

  private async loadRawHistory(params: {
    channelId: string;
    threadId?: string;
    excludeMessageId?: string;
    excludeTurnId?: string;
  }) {
    const { channelId, threadId, excludeMessageId, excludeTurnId } = params;
    const contextLimit = this.config.contextHistoryLimit;
    const mainTake = contextLimit * 2 + 1;

    const [historyRowsDescRaw, threadRootRow] = await Promise.all([
      this.prisma.message.findMany({
        where: { channelId, threadId: threadId ?? null, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: mainTake,
      }),
      threadId
        ? this.prisma.message.findFirst({
            where: { id: threadId, channelId, deletedAt: null },
          })
        : Promise.resolve(null),
    ]);

    const historyRowsDesc = historyRowsDescRaw as unknown as MessageRow[];
    const root = (threadRootRow as unknown as MessageRow | null) ?? undefined;

    let recentlySettledSlowRows: MessageRow[] = [];
    if (historyRowsDesc.length >= mainTake) {
      const oldestWindowCreatedAt = historyRowsDesc[historyRowsDesc.length - 1]?.createdAt;
      if (oldestWindowCreatedAt) {
        recentlySettledSlowRows = (await this.prisma.message.findMany({
          where: {
            channelId,
            threadId: threadId ?? null,
            deletedAt: null,
            senderAgentId: { not: null },
            createdAt: { lt: oldestWindowCreatedAt },
            updatedAt: { gte: oldestWindowCreatedAt },
          },
          orderBy: { updatedAt: 'desc' },
          take: contextLimit,
        })) as unknown as MessageRow[];
      }
    }

    const originRow = root?.agentRequestId
      ? await this.prisma.message.findFirst({
          where: { id: root.agentRequestId, channelId, deletedAt: null },
        })
      : null;
    const origin = (originRow as unknown as MessageRow | null) ?? undefined;
    const forkAnchor = origin ?? root;
    const skipAncestors = ConversationHistoryPolicy.isIsolatedBridgeThread(root);
    const ancestorLimit = this.config.threadAncestorHistoryLimit;

    const [ancestorRowsDescRaw, postForkMainCount] = await Promise.all([
      !skipAncestors && threadId && forkAnchor && ancestorLimit > 0
        ? this.prisma.message.findMany({
            where: {
              channelId,
              threadId: null,
              deletedAt: null,
              createdAt: { lt: forkAnchor.createdAt },
            },
            orderBy: { createdAt: 'desc' },
            take: ancestorLimit * 2 + 1,
          })
        : Promise.resolve([]),
      !skipAncestors && threadId && root && typeof this.prisma.message.count === 'function'
        ? this.prisma.message.count({
            where: {
              channelId,
              threadId: null,
              deletedAt: null,
              createdAt: { gt: root.createdAt },
            },
          })
        : Promise.resolve(0),
    ]);

    const { scopedRawHistoryRows, historyMeta } = TurnHistoryMapper.assembleScopedHistoryRows({
      threadId,
      contextLimit,
      ancestorLimit,
      excludeMessageId,
      excludeTurnId,
      historyRowsDesc,
      recentlySettledSlowRows,
      ancestorRowsDescRaw: ancestorRowsDescRaw as unknown as MessageRow[],
      origin,
      root,
      postForkMainCount,
    });

    return { historyRowsDesc, threadRootRow: root, scopedRawHistoryRows, historyMeta };
  }

  private async loadUserNameMap(rows: readonly (MessageRow | null | undefined)[]): Promise<Map<string, string>> {
    const userIds = [
      ...new Set(
        rows
          .map((r) => r?.senderUserId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    ];
    if (userIds.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true },
    });
    return new Map(
      users.map((u) => [u.id, this.authService.resolveDisplayName(u.name, u.email)]),
    );
  }

  private async loadThreadReplyCounts(channelId: string, parentIds: readonly string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (parentIds.length === 0) return counts;
    if (typeof this.prisma.message.groupBy === 'function') {
      const grouped = await this.prisma.message.groupBy({
        by: ['threadId'],
        where: { channelId, deletedAt: null, threadId: { in: [...parentIds] } },
        _count: { _all: true },
      });
      for (const item of grouped) {
        if (item.threadId && item._count._all > 0) counts.set(item.threadId, item._count._all);
      }
      return counts;
    }
    if (typeof this.prisma.message.findMany === 'function') {
      const parentSet = new Set(parentIds);
      const rows = await this.prisma.message.findMany({
        where: { channelId, deletedAt: null, threadId: { in: [...parentIds] } },
        select: { threadId: true },
      });
      for (const row of rows) {
        if (row.threadId && parentSet.has(row.threadId)) {
          counts.set(row.threadId, (counts.get(row.threadId) ?? 0) + 1);
        }
      }
    }
    return counts;
  }

  private async mergeContextAttachments(params: {
    channelId: string;
    threadId: string | null;
    saved: MessageRow;
    priorityGroups: Array<{ sourceMessageId: string; attachments: readonly BuiltTurnAttachment[] }>;
  }): Promise<BuiltTurnAttachment[]> {
    const groups = [...params.priorityGroups];
    const contextIds = ConversationHistoryPolicy.extractContextAttachmentIds(params.saved);
    if (contextIds.length > 0) {
      const rows = await this.prisma.message.findMany({
        where: { id: { in: contextIds }, channelId: params.channelId, threadId: params.threadId, deletedAt: null },
        select: { id: true, attachments: true },
      });
      const byId = new Map(
        rows.map((r) => [r.id, (r.attachments as unknown as MessageAttachment[] | null) ?? []]),
      );
      for (const id of contextIds) {
        const list = byId.get(id);
        if (list?.length) groups.push({ sourceMessageId: id, attachments: list });
      }
    }
    return TurnHistoryMapper.mergePriorityAttachments(groups, MAX_TRIGGER_ATTACHMENTS);
  }

  private async formatHistoryMessages(params: {
    channelId: string;
    threadId: string | null;
    scopedRawHistoryRows: ScopedHistoryRow[];
    extraContentRows?: MessageRow[];
    botNameMap: Map<string, string>;
    userNameMap: Map<string, string>;
    excludeMessageId?: string;
    excludeTurnId?: string;
  }): Promise<BuzzTurnContext['messages']> {
    const historyMessages = TurnHistoryMapper.projectHistoryMessages({
      ...params,
      activeTurns: this.turnState ? [...this.turnState.entries()].map(([, turn]) => turn) : [],
    });

    if (!params.threadId) {
      const mainIds = historyMessages.map((item) => item.id).filter((id): id is string => Boolean(id));
      const threadReplyCounts = await this.loadThreadReplyCounts(params.channelId, mainIds);
      for (const item of historyMessages) {
        const count = item.id ? threadReplyCounts.get(item.id) : undefined;
        if (count && count > 0) item.threadReplyCount = count;
      }
      await this.sharedContext?.enrichMainChannelThreadDigests({
        channelId: params.channelId,
        historyMessages,
        scopedRawHistoryRows: params.scopedRawHistoryRows,
        botNameMap: params.botNameMap,
      });
    }
    return historyMessages;
  }

  private async resolveSender(
    senderAgentId: string | null,
    senderUserId: string | null,
    botNameMap: Map<string, string>,
    userNameMap?: Map<string, string>,
  ) {
    if (senderAgentId) {
      return { senderId: senderAgentId, senderName: botNameMap.get(senderAgentId) || senderAgentId };
    }
    const senderId = senderUserId || 'anonymous';
    const cachedName = userNameMap?.get(senderId);
    if (cachedName) return { senderId, senderName: cachedName };
    const senderUser = await this.prisma.user.findUnique({
      where: { id: senderId },
      select: { id: true, name: true, email: true },
    });
    return {
      senderId,
      senderName: senderUser ? this.authService.resolveDisplayName(senderUser.name, senderUser.email) : senderId,
    };
  }
}
