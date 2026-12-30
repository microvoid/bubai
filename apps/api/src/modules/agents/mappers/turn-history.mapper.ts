import { Injectable } from '@nestjs/common';
import type { MessageAttachment } from '@bubai/db';
import { isDownloadableUploadAttachment } from '@bubx/bot-adapters/transports/gateway';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import type { MessageRow } from '../../../common/events/domain-events.js';
import {
  ConversationHistoryPolicy,
  type ActiveTurnHintSource,
  type ScopedHistoryRow,
} from '../policies/conversation-history.policy.js';

export type BuiltTurnAttachment = MessageAttachment & {
  sourceMessageId?: string;
  sourceIndex?: number;
};

export interface BuiltTurnReplyTo {
  id: string;
  sender: string;
  senderId?: string;
  role: 'human' | 'agent';
  content: string;
  createdAt?: number;
  attachments?: BuiltTurnAttachment[];
}

export interface BuiltTurnHistoryMeta {
  omittedAncestorCount?: number;
  postForkMainCount?: number;
}

@Injectable()
export class TurnHistoryMapper {
  static buildReplyTo(params: {
    replyToRow: MessageRow;
    botNameMap: Map<string, string>;
    userNameMap: Map<string, string>;
    contentLookupRows: MessageRow[];
  }): BuiltTurnReplyTo {
    const { replyToRow, botNameMap, userNameMap, contentLookupRows } = params;
    const replyAttachments = Array.isArray(replyToRow.attachments)
      ? replyToRow.attachments.map((att, idx) => ({
          ...att,
          sourceMessageId: replyToRow.id,
          sourceIndex: idx,
        }))
      : [];
    const replyRole = replyToRow.senderAgentId ? ('agent' as const) : ('human' as const);
    const replySenderId = replyToRow.senderAgentId || replyToRow.senderUserId || undefined;
    const replySender = replyToRow.senderAgentId
      ? botNameMap.get(replyToRow.senderAgentId) || replyToRow.senderAgentId
      : userNameMap.get(replyToRow.senderUserId || '') || replyToRow.senderUserId || 'User';
    const replyCreatedAt = ConversationHistoryPolicy.toTimestampMs(replyToRow.createdAt);
    let replyContent = replyToRow.content;
    if (replyToRow.card?.status === 'running' && !replyContent.trim()) {
      const replyTriggerId = replyToRow.card?.triggerMessageId ?? replyToRow.agentRequestId ?? undefined;
      const replyTriggerRow = replyTriggerId
        ? contentLookupRows.find((row) => row.id === replyTriggerId)
        : undefined;
      replyContent = ConversationHistoryPolicy.formatInFlightHint(replyTriggerRow?.content);
    }
    return {
      id: replyToRow.id,
      sender: replySender,
      ...(replySenderId ? { senderId: replySenderId } : {}),
      role: replyRole,
      content: replyContent,
      ...(replyCreatedAt !== undefined ? { createdAt: replyCreatedAt } : {}),
      ...(replyAttachments.length ? { attachments: replyAttachments } : {}),
    };
  }

  static assembleScopedHistoryRows(params: {
    threadId?: string;
    contextLimit: number;
    ancestorLimit: number;
    excludeMessageId?: string;
    excludeTurnId?: string;
    historyRowsDesc: MessageRow[];
    recentlySettledSlowRows: MessageRow[];
    ancestorRowsDescRaw: MessageRow[];
    origin?: MessageRow;
    root?: MessageRow;
    postForkMainCount: number;
  }): { scopedRawHistoryRows: ScopedHistoryRow[]; historyMeta?: BuiltTurnHistoryMeta } {
    const {
      threadId,
      contextLimit,
      ancestorLimit,
      excludeMessageId,
      excludeTurnId,
      historyRowsDesc,
      recentlySettledSlowRows,
      ancestorRowsDescRaw,
      origin,
      root,
      postForkMainCount,
    } = params;

    const ancestorRowsDescAll = ancestorRowsDescRaw.filter(
      (r) =>
        r.id !== excludeMessageId &&
        r.id !== threadId &&
        r.id !== origin?.id &&
        ConversationHistoryPolicy.isDisplayableHistoryRow(r, excludeMessageId, excludeTurnId),
    );
    const omittedAncestorCount =
      ancestorLimit > 0 ? Math.max(0, ancestorRowsDescAll.length - ancestorLimit) : 0;
    const keptAncestorsAsc = ancestorRowsDescAll
      .slice(0, ancestorLimit)
      .sort(ConversationHistoryPolicy.compareRowsByEffectiveTimeAsc);

    const mergedWindowById = new Map<string, MessageRow>();
    for (const row of [...historyRowsDesc, ...recentlySettledSlowRows]) {
      if (!mergedWindowById.has(row.id)) mergedWindowById.set(row.id, row);
    }
    const cleanWindowAsc = [...mergedWindowById.values()]
      .filter(
        (r) =>
          r.id !== excludeMessageId &&
          r.id !== threadId &&
          r.id !== origin?.id &&
          ConversationHistoryPolicy.isDisplayableHistoryRow(r, excludeMessageId, excludeTurnId),
      )
      .sort((a, b) => ConversationHistoryPolicy.compareRowsByEffectiveTimeAsc(b, a))
      .slice(0, contextLimit)
      .sort(ConversationHistoryPolicy.compareRowsByEffectiveTimeAsc);

    const seenHistoryIds = new Set<string>();
    const scopedCandidates: ScopedHistoryRow[] = threadId
      ? [
          ...keptAncestorsAsc.map((row) => ({ row, scope: 'ancestor' as const })),
          ...(origin && origin.id !== excludeMessageId
            ? [{ row: origin, scope: 'ancestor' as const }]
            : []),
          ...(root && root.id !== excludeMessageId
            ? [{ row: root, scope: 'thread_root' as const }]
            : []),
          ...cleanWindowAsc.map((row) => ({ row, scope: 'thread_reply' as const })),
        ]
      : cleanWindowAsc.map((row) => ({ row }));

    const scopedRawHistoryRows = scopedCandidates.filter(({ row }) => {
      if (seenHistoryIds.has(row.id)) return false;
      seenHistoryIds.add(row.id);
      return true;
    });

    const historyMeta: BuiltTurnHistoryMeta | undefined =
      omittedAncestorCount > 0 || postForkMainCount > 0
        ? {
            ...(omittedAncestorCount > 0 ? { omittedAncestorCount } : {}),
            ...(postForkMainCount > 0 ? { postForkMainCount } : {}),
          }
        : undefined;

    return { scopedRawHistoryRows, historyMeta };
  }

  static mergePriorityAttachments(
    groups: ReadonlyArray<{ sourceMessageId: string; attachments: readonly BuiltTurnAttachment[] }>,
    maxAttachments: number,
  ): BuiltTurnAttachment[] {
    const merged: BuiltTurnAttachment[] = [];
    const seen = new Set<string>();
    for (const group of groups) {
      for (let idx = 0; idx < group.attachments.length; idx += 1) {
        if (merged.length >= maxAttachments) return merged;
        const att = group.attachments[idx]!;
        if (!isDownloadableUploadAttachment(att)) continue;
        const key = att.id || att.url;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceIndex =
          typeof att.sourceIndex === 'number' && Number.isInteger(att.sourceIndex) && att.sourceIndex >= 0
            ? att.sourceIndex
            : idx;
        merged.push({ ...att, sourceMessageId: group.sourceMessageId, sourceIndex });
      }
    }
    return merged;
  }

  static projectHistoryMessages(params: {
    channelId: string;
    threadId: string | null;
    scopedRawHistoryRows: ScopedHistoryRow[];
    extraContentRows?: MessageRow[];
    activeTurns?: ActiveTurnHintSource[];
    botNameMap: Map<string, string>;
    userNameMap: Map<string, string>;
    excludeMessageId?: string;
    excludeTurnId?: string;
  }): BuzzTurnContext['messages'] {
    const {
      channelId,
      threadId,
      scopedRawHistoryRows,
      extraContentRows = [],
      activeTurns = [],
      botNameMap,
      userNameMap,
      excludeMessageId,
      excludeTurnId,
    } = params;

    const rowContentById = new Map<string, string>();
    for (const row of extraContentRows) {
      if (row.content.trim().length > 0) rowContentById.set(row.id, row.content);
    }
    for (const { row } of scopedRawHistoryRows) {
      if (row.content.trim().length > 0) rowContentById.set(row.id, row.content);
    }

    const seenInFlight = new Set<string>();
    const historyMessages: BuzzTurnContext['messages'] = [];

    for (const { row, scope } of scopedRawHistoryRows) {
      if (ConversationHistoryPolicy.extractMessageKind(row.adapterMeta) === 'progress') continue;
      if (row.card?.status === 'running') {
        if (!row.senderAgentId || row.id === excludeTurnId) continue;
        const triggerId = row.card?.triggerMessageId ?? row.agentRequestId ?? undefined;
        if (excludeMessageId && triggerId === excludeMessageId) continue;
        const key = `${row.senderAgentId}:${triggerId ?? ''}`;
        if (seenInFlight.has(key)) continue;
        seenInFlight.add(key);
        const createdAt = ConversationHistoryPolicy.toTimestampMs(row.createdAt);
        historyMessages.push({
          sender: botNameMap.get(row.senderAgentId) || row.senderAgentId,
          senderId: row.senderAgentId,
          role: 'agent',
          status: 'running',
          ...(triggerId ? { triggerMessageId: triggerId } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(scope ? { scope } : {}),
          content: ConversationHistoryPolicy.formatInFlightHint(
            triggerId ? rowContentById.get(triggerId) : undefined,
          ),
        });
        continue;
      }
      if (ConversationHistoryPolicy.isConversationNoiseRow(row)) continue;

      const attachments = Array.isArray(row.attachments) && row.attachments.length > 0 ? row.attachments : undefined;
      const senderId = row.senderAgentId || row.senderUserId || undefined;
      const createdAt = ConversationHistoryPolicy.toTimestampMs(row.createdAt);
      const completedAt = ConversationHistoryPolicy.computeCompletedAtMs(row);
      const includeCompletedAt = Boolean(
        completedAt !== undefined && createdAt !== undefined && completedAt > createdAt + 1000,
      );
      const triggerId = row.card?.triggerMessageId ?? row.agentRequestId ?? undefined;
      const explicitKind = ConversationHistoryPolicy.extractMessageKind(row.adapterMeta);
      const messageKind = explicitKind ?? (row.senderAgentId ? 'final' : undefined);

      historyMessages.push({
        id: row.id,
        sender: row.senderAgentId
          ? botNameMap.get(row.senderAgentId) || row.senderAgentId
          : userNameMap.get(row.senderUserId || '') || row.senderUserId || 'User',
        ...(senderId ? { senderId } : {}),
        role: row.senderAgentId ? ('agent' as const) : ('human' as const),
        content: row.content,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(includeCompletedAt
          ? { completedAt, ...(triggerId ? { triggerMessageId: triggerId } : {}) }
          : {}),
        ...(scope ? { scope } : {}),
        replyToId: row.replyToId ?? null,
        ...(messageKind ? { messageKind } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }

    const filteredActiveTurns = activeTurns
      .filter((turn) => {
        if (turn.channelId !== channelId) return false;
        if ((turn.threadId ?? null) !== threadId) return false;
        if (excludeTurnId && turn.turnId === excludeTurnId) return false;
        if (excludeMessageId && turn.triggerMessageId === excludeMessageId) return false;
        return true;
      })
      .sort((a, b) => a.startedAt - b.startedAt);

    for (const turn of filteredActiveTurns) {
      const triggerId = turn.triggerMessageId || undefined;
      const key = `${turn.botId}:${triggerId ?? ''}`;
      if (seenInFlight.has(key)) continue;
      seenInFlight.add(key);
      const hintEntry = {
        sender: turn.botName || botNameMap.get(turn.botId) || turn.botId,
        senderId: turn.botId,
        role: 'agent' as const,
        status: 'running' as const,
        ...(triggerId ? { triggerMessageId: triggerId } : {}),
        ...(Number.isFinite(turn.startedAt) ? { createdAt: turn.startedAt } : {}),
        ...(threadId ? { scope: 'thread_reply' as const } : {}),
        content: ConversationHistoryPolicy.formatInFlightHint(
          triggerId ? rowContentById.get(triggerId) : undefined,
        ),
      };
      const anchorIndex = triggerId
        ? historyMessages.findIndex((item) => item.id === triggerId)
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

    return historyMessages;
  }
}
