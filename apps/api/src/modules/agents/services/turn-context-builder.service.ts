import { Inject, Injectable, Optional } from '@nestjs/common';
import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import { AuthService } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { TurnStateService } from './turn-state.service.js';

export interface BuiltTurnContext {
  senderId: string;
  senderName: string;
  request: MessageRow;
  triggerAttachments: MessageAttachment[];
  attachmentSourceId: string | null;
  attachmentNote: string;
  historyMessages: BuzzTurnContext['messages'];
}

const MAX_TRIGGER_ATTACHMENTS = 8;

function formatInFlightHint(triggerContent?: string): string {
  const cleaned = triggerContent?.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '[正在处理上一条消息，尚未完成]';
  const snippet = cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned;
  return `[正在处理「${snippet}」，尚未完成]`;
}

function isIsolatedBridgeThread(root?: MessageRow): boolean {
  return (
    (root?.adapterMeta as { bridge?: { isolatedThread?: unknown } } | null)?.bridge
      ?.isolatedThread === true
  );
}

function extractContextAttachmentIds(saved: MessageRow): string[] {
  const raw = (
    saved.adapterMeta as { bridge?: { contextAttachmentMessageIds?: unknown } } | null
  )?.bridge?.contextAttachmentMessageIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 16);
}

@Injectable()
export class TurnContextBuilderService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly authService: AuthService,
    @Optional() private readonly turnState?: TurnStateService,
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
    const { senderId, senderName } = await this.resolveSender(senderAgentId, saved.senderUserId, botNameMap);

    const loaded = await this.loadRawHistory({
      channelId,
      threadId,
      excludeMessageId: saved.id,
    });

    const bareMention =
      !hasFiles &&
      saved.senderUserId &&
      targets.some((agent) =>
        [agent.name, agent.defaultName, agent.id].some(
          (name) => trimmed.toLowerCase() === `@${name.toLowerCase()}`,
        ),
      );
    const triggerIndex = loaded.historyRowsDesc.findIndex((row) => row.id === saved.id);
    const preceding = triggerIndex >= 0 ? loaded.historyRowsDesc[triggerIndex + 1] : undefined;
    const request =
      bareMention && preceding?.senderUserId === saved.senderUserId && preceding.createdAt < saved.createdAt
        ? preceding
        : saved;
    const inheritedAttachments =
      !hasFiles && request.id !== saved.id && request.attachments?.length ? request.attachments : [];
    const baseTriggerAttachments = hasFiles ? attachments : inheritedAttachments;
    const triggerAttachments = await this.mergeContextAttachments({
      channelId,
      threadId: threadId ?? null,
      saved,
      base: baseTriggerAttachments,
    });
    const attachmentSourceId = inheritedAttachments.length ? request.id : null;
    const attachmentNote = triggerAttachments.length
      ? `\n\n[附件]\n${triggerAttachments.map((a) => `- ${a.name} (${a.mimeType}, http://localhost:${this.config.port}${a.url})`).join('\n')}`
      : '';

    const historyMessages = this.formatHistoryMessages({
      channelId,
      threadId: threadId ?? null,
      rawHistoryRows: loaded.rawHistoryRows,
      botNameMap,
      userNameMap: loaded.userNameMap,
      excludeMessageId: saved.id,
    });

    return {
      senderId,
      senderName,
      request,
      triggerAttachments,
      attachmentSourceId,
      attachmentNote,
      historyMessages,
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

    const loaded = await this.loadRawHistory({
      channelId,
      threadId,
      excludeMessageId,
    });

    return this.formatHistoryMessages({
      channelId,
      threadId: threadId ?? null,
      rawHistoryRows: loaded.rawHistoryRows,
      botNameMap,
      userNameMap: loaded.userNameMap,
      excludeMessageId,
      excludeTurnId,
    });
  }

  private async loadRawHistory(params: {
    channelId: string;
    threadId?: string;
    excludeMessageId?: string;
  }) {
    const { channelId, threadId, excludeMessageId } = params;
    const contextLimit = this.config.contextHistoryLimit;

    const [historyRowsDescRaw, threadRootRow, allUsers] = await Promise.all([
      this.prisma.message.findMany({
        where: {
          channelId,
          threadId: threadId ?? null,
          deletedAt: null,
        },
        orderBy: { createdAt: 'desc' },
        take: contextLimit + 1,
      }),
      threadId
        ? this.prisma.message.findFirst({
            where: { id: threadId, channelId, deletedAt: null },
          })
        : Promise.resolve(null),
      this.prisma.user.findMany({
        select: { id: true, name: true, email: true },
      }),
    ]);

    const historyRowsDesc = historyRowsDescRaw as unknown as MessageRow[];
    const threadRootRows = threadRootRow ? [threadRootRow as unknown as MessageRow] : [];
    const userNameMap = new Map(
      allUsers.map((u) => [u.id, this.authService.resolveDisplayName(u.name, u.email)]),
    );

    const [root] = threadRootRows;
    const originRow = root?.agentRequestId
      ? await this.prisma.message.findFirst({
          where: { id: root.agentRequestId, channelId, deletedAt: null },
        })
      : null;
    const origin = (originRow as unknown as MessageRow | null) ?? undefined;
    const forkAnchor = origin ?? root;
    const skipAncestors = isIsolatedBridgeThread(root);
    const ancestorRowsDesc = (
      !skipAncestors && threadId && forkAnchor && this.config.threadAncestorHistoryLimit > 0
        ? await this.prisma.message.findMany({
            where: {
              channelId,
              threadId: null,
              deletedAt: null,
              createdAt: { lt: forkAnchor.createdAt },
            },
            orderBy: { createdAt: 'desc' },
            take: this.config.threadAncestorHistoryLimit,
          })
        : []
    ) as unknown as MessageRow[];

    const seenHistoryIds = new Set<string>();
    const rawHistoryRows = [
      ...ancestorRowsDesc
        .filter((r) => r.id !== excludeMessageId && r.id !== threadId && r.id !== origin?.id)
        .reverse(),
      ...(origin ? [origin] : []),
      ...threadRootRows,
      ...historyRowsDesc
        .filter((r) => r.id !== excludeMessageId && r.id !== threadId && r.id !== origin?.id)
        .slice(0, contextLimit)
        .reverse(),
    ].filter((r) => {
      if (seenHistoryIds.has(r.id)) return false;
      seenHistoryIds.add(r.id);
      return true;
    });

    return { historyRowsDesc, rawHistoryRows, userNameMap };
  }

  private async mergeContextAttachments(params: {
    channelId: string;
    threadId: string | null;
    saved: MessageRow;
    base: MessageAttachment[];
  }): Promise<MessageAttachment[]> {
    const contextIds = extractContextAttachmentIds(params.saved);
    if (contextIds.length === 0) return params.base;

    const rows = await this.prisma.message.findMany({
      where: {
        id: { in: contextIds },
        channelId: params.channelId,
        threadId: params.threadId,
        deletedAt: null,
      },
      select: { id: true, attachments: true },
    });
    const byId = new Map(
      rows.map((r) => [r.id, (r.attachments as unknown as MessageAttachment[] | null) ?? []]),
    );

    const merged: MessageAttachment[] = [];
    const seen = new Set<string>();
    const pushUnique = (list: MessageAttachment[]) => {
      for (const att of list) {
        if (merged.length >= MAX_TRIGGER_ATTACHMENTS) return;
        const key = att.id || att.url;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(att);
      }
    };

    pushUnique(params.base);
    for (const id of contextIds) {
      const list = byId.get(id);
      if (list?.length) pushUnique(list);
      if (merged.length >= MAX_TRIGGER_ATTACHMENTS) break;
    }
    return merged;
  }

  private formatHistoryMessages(params: {
    channelId: string;
    threadId: string | null;
    rawHistoryRows: MessageRow[];
    botNameMap: Map<string, string>;
    userNameMap: Map<string, string>;
    excludeMessageId?: string;
    excludeTurnId?: string;
  }): BuzzTurnContext['messages'] {
    const {
      channelId,
      threadId,
      rawHistoryRows,
      botNameMap,
      userNameMap,
      excludeMessageId,
      excludeTurnId,
    } = params;

    const rowContentById = new Map<string, string>();
    for (const row of rawHistoryRows) {
      if (row.content.trim().length > 0) rowContentById.set(row.id, row.content);
    }

    const seenInFlight = new Set<string>();
    const historyMessages: BuzzTurnContext['messages'] = [];

    for (const rawRow of rawHistoryRows) {
      const row = rawRow.attachments?.length
        ? {
            ...rawRow,
            content: [
              rawRow.content,
              '[附件]',
              ...rawRow.attachments.map((a) => `- ${a.name} (${a.mimeType}, ${a.url})`),
            ]
              .join('\n')
              .trim(),
          }
        : rawRow;

      if (row.card?.status === 'running') {
        if (!row.senderAgentId) continue;
        if (row.id === excludeTurnId) continue;
        if (excludeMessageId && row.agentRequestId === excludeMessageId) continue;
        const key = `${row.senderAgentId}:${row.agentRequestId ?? ''}`;
        if (seenInFlight.has(key)) continue;
        seenInFlight.add(key);
        historyMessages.push({
          sender: botNameMap.get(row.senderAgentId) || row.senderAgentId,
          role: 'agent',
          content: formatInFlightHint(row.agentRequestId ? rowContentById.get(row.agentRequestId) : undefined),
        });
        continue;
      }

      if (
        row.content.trim().length === 0 ||
        row.content.startsWith('正在向本地 Botmux') ||
        row.content.startsWith('已在本地 Botmux 启动会话') ||
        row.content.startsWith('主会话正忙，正在并行启动')
      ) {
        continue;
      }

      historyMessages.push({
        id: row.id,
        sender: row.senderAgentId
          ? botNameMap.get(row.senderAgentId) || row.senderAgentId
          : userNameMap.get(row.senderUserId || '') || row.senderUserId || 'User',
        role: row.senderAgentId ? ('agent' as const) : ('human' as const),
        content: row.content,
      });
    }

    if (this.turnState) {
      const activeTurns = [...this.turnState.entries()]
        .map(([, turn]) => turn)
        .filter((turn) => {
          if (turn.channelId !== channelId) return false;
          if ((turn.threadId ?? null) !== threadId) return false;
          if (excludeTurnId && turn.turnId === excludeTurnId) return false;
          if (excludeMessageId && turn.triggerMessageId === excludeMessageId) return false;
          return true;
        })
        .sort((a, b) => a.startedAt - b.startedAt);

      for (const turn of activeTurns) {
        const key = `${turn.botId}:${turn.triggerMessageId ?? ''}`;
        if (seenInFlight.has(key)) continue;
        seenInFlight.add(key);
        const hintEntry = {
          sender: turn.botName || botNameMap.get(turn.botId) || turn.botId,
          role: 'agent' as const,
          content: formatInFlightHint(
            turn.triggerMessageId ? rowContentById.get(turn.triggerMessageId) : undefined,
          ),
        };
        const anchorIndex = turn.triggerMessageId
          ? historyMessages.findIndex((item) => item.id === turn.triggerMessageId)
          : -1;
        if (anchorIndex >= 0) {
          let insertAt = anchorIndex + 1;
          while (insertAt < historyMessages.length && !historyMessages[insertAt].id) {
            insertAt += 1;
          }
          historyMessages.splice(insertAt, 0, hintEntry);
        } else {
          historyMessages.push(hintEntry);
        }
      }
    }

    return historyMessages;
  }

  private async resolveSender(
    senderAgentId: string | null,
    senderUserId: string | null,
    botNameMap: Map<string, string>,
  ) {
    if (senderAgentId) {
      return { senderId: senderAgentId, senderName: botNameMap.get(senderAgentId) || senderAgentId };
    }
    const senderId = senderUserId || 'anonymous';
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
