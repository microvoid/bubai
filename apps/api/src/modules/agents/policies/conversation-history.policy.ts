import { Injectable } from '@nestjs/common';
import type { MessageRow } from '../../../common/events/domain-events.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';

const FALLBACK_RUNTIME_ERROR_RE =
  /^(?:等待(?: Botmux )?回复超时|本地 CLI 进程因重启已中断|本地 bub (?:已停止\/重启|排空超时已重启)，本次回复已中断|Agent 派发失败|Agent turn (?:timeout|interrupted|dispatch_failed|failed)|Turn timed out(?::.*)?|Agent .+ is offline \(not connected to \/ws\/bot\))$/i;

export const BARE_MENTION_WINDOW_MS = 5 * 60_000;

export type HistoryItemScope = 'ancestor' | 'thread_root' | 'thread_reply';

export interface ScopedHistoryRow {
  row: MessageRow;
  scope?: HistoryItemScope;
}

export interface ActiveTurnHintSource {
  turnId: string;
  channelId: string;
  threadId?: string | null;
  triggerMessageId?: string;
  botId: string;
  botName?: string;
  startedAt: number;
}

@Injectable()
export class ConversationHistoryPolicy {
  static extractMessageKind(
    adapterMeta: Record<string, unknown> | null | undefined,
  ): 'final' | 'auxiliary' | 'progress' | undefined {
    const kind = adapterMeta?.messageKind;
    if (kind === 'final' || kind === 'auxiliary' || kind === 'progress') {
      return kind;
    }
    return undefined;
  }

  static isConversationNoiseRow(
    row: Pick<MessageRow, 'content' | 'attachments' | 'card' | 'adapterMeta'>,
  ): boolean {
    if (ConversationHistoryPolicy.extractMessageKind(row.adapterMeta) === 'progress') {
      return true;
    }
    const trimmed = (row.content || '').trim();
    const hasAttachments = Array.isArray(row.attachments) && row.attachments.length > 0;
    const cardStatus = row.card?.status;
    if (
      (cardStatus === 'timeout' || cardStatus === 'dispatch_failed' || cardStatus === 'interrupted') &&
      !hasAttachments &&
      (trimmed.length === 0 || FALLBACK_RUNTIME_ERROR_RE.test(trimmed))
    ) {
      return true;
    }
    if (!hasAttachments && trimmed.length === 0) {
      return true;
    }
    if (
      trimmed.startsWith('正在向本地 Botmux') ||
      trimmed.startsWith('已在本地 Botmux 启动会话') ||
      trimmed.startsWith('主会话正忙，正在并行启动')
    ) {
      return true;
    }
    return false;
  }

  static formatInFlightHint(triggerContent?: string): string {
    const cleaned = triggerContent?.replace(/\s+/g, ' ').trim();
    if (!cleaned) return '[正在处理上一条消息，尚未完成]';
    const snippet = cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned;
    return `[正在处理「${snippet}」，尚未完成]`;
  }

  static isIsolatedBridgeThread(root?: MessageRow): boolean {
    return (
      (root?.adapterMeta as { bridge?: { isolatedThread?: unknown } } | null)?.bridge
        ?.isolatedThread === true
    );
  }

  static extractContextAttachmentIds(saved: MessageRow): string[] {
    const raw = (
      saved.adapterMeta as { bridge?: { contextAttachmentMessageIds?: unknown } } | null
    )?.bridge?.contextAttachmentMessageIds;
    if (!Array.isArray(raw)) return [];
    return raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 16);
  }

  static toTimestampMs(value: Date | number | null | undefined): number | undefined {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return undefined;
  }

  static computeCompletedAtMs(row: MessageRow): number | undefined {
    if (!row.senderAgentId || row.card?.status === 'running') return undefined;
    const createdAt = ConversationHistoryPolicy.toTimestampMs(row.createdAt);
    const finishedAt = ConversationHistoryPolicy.toTimestampMs(row.card?.finishedAt);
    if (finishedAt !== undefined) return finishedAt;
    const updatedAt = ConversationHistoryPolicy.toTimestampMs(row.updatedAt);
    if (createdAt !== undefined && updatedAt !== undefined && updatedAt > createdAt + 1000) {
      return updatedAt;
    }
    return undefined;
  }

  static effectiveRowTimeMs(row: MessageRow): number {
    const createdAt = ConversationHistoryPolicy.toTimestampMs(row.createdAt) ?? 0;
    const completedAt = ConversationHistoryPolicy.computeCompletedAtMs(row);
    return completedAt !== undefined ? Math.max(createdAt, completedAt) : createdAt;
  }

  static compareRowsByEffectiveTimeAsc(a: MessageRow, b: MessageRow): number {
    const diff =
      ConversationHistoryPolicy.effectiveRowTimeMs(a) -
      ConversationHistoryPolicy.effectiveRowTimeMs(b);
    if (diff !== 0) return diff;
    const createdDiff =
      (ConversationHistoryPolicy.toTimestampMs(a.createdAt) ?? 0) -
      (ConversationHistoryPolicy.toTimestampMs(b.createdAt) ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  }

  static isDisplayableHistoryRow(
    row: MessageRow,
    excludeMessageId?: string,
    excludeTurnId?: string,
  ): boolean {
    if (ConversationHistoryPolicy.extractMessageKind(row.adapterMeta) === 'progress') {
      return false;
    }
    if (row.card?.status === 'running') {
      if (!row.senderAgentId) return false;
      if (excludeTurnId && row.id === excludeTurnId) return false;
      const triggerId = row.card?.triggerMessageId ?? row.agentRequestId ?? undefined;
      if (excludeMessageId && triggerId === excludeMessageId) return false;
      return true;
    }
    return !ConversationHistoryPolicy.isConversationNoiseRow(row);
  }

  static resolveBareMentionRequest(params: {
    saved: MessageRow;
    trimmed: string;
    hasFiles: boolean;
    hasReplyTo: boolean;
    threadId?: string;
    targets: ResolvedAgent[];
    historyRowsDesc: MessageRow[];
    threadRootRow?: MessageRow;
  }): MessageRow {
    const { saved, trimmed, hasFiles, hasReplyTo, threadId, targets, historyRowsDesc, threadRootRow } = params;
    const bareMention = Boolean(
      !hasFiles &&
        !hasReplyTo &&
        saved.senderUserId &&
        targets.some((agent) =>
          [agent.name, agent.defaultName, agent.id].some(
            (name) => trimmed.toLowerCase() === `@${name.toLowerCase()}`,
          ),
        ),
    );
    if (!bareMention) return saved;

    const savedMs = ConversationHistoryPolicy.toTimestampMs(saved.createdAt);
    const triggerIndex = historyRowsDesc.findIndex((row) => row.id === saved.id);
    const startIndex = triggerIndex >= 0 ? triggerIndex + 1 : 0;
    let preceding: MessageRow | undefined;
    for (let i = startIndex; i < historyRowsDesc.length; i += 1) {
      const candidate = historyRowsDesc[i]!;
      if (candidate.id === saved.id) continue;
      const candMs = ConversationHistoryPolicy.toTimestampMs(candidate.createdAt);
      if (savedMs !== undefined && candMs !== undefined && candMs >= savedMs) continue;
      if (ConversationHistoryPolicy.extractMessageKind(candidate.adapterMeta) === 'progress') continue;
      if (candidate.card?.status === 'running') continue;
      if (ConversationHistoryPolicy.isConversationNoiseRow(candidate)) continue;
      preceding = candidate;
      break;
    }
    if (!preceding && threadId && threadRootRow && threadRootRow.id !== saved.id) {
      const rootMs = ConversationHistoryPolicy.toTimestampMs(threadRootRow.createdAt);
      if (
        (savedMs === undefined || rootMs === undefined || rootMs < savedMs) &&
        ConversationHistoryPolicy.extractMessageKind(threadRootRow.adapterMeta) !== 'progress' &&
        threadRootRow.card?.status !== 'running' &&
        !ConversationHistoryPolicy.isConversationNoiseRow(threadRootRow)
      ) {
        preceding = threadRootRow;
      }
    }
    const precedingMs = preceding ? ConversationHistoryPolicy.toTimestampMs(preceding.createdAt) : undefined;
    const withinWindow =
      savedMs !== undefined &&
      precedingMs !== undefined &&
      precedingMs < savedMs &&
      savedMs - precedingMs <= BARE_MENTION_WINDOW_MS;
    return preceding && preceding.senderUserId === saved.senderUserId && withinWindow
      ? preceding
      : saved;
  }
}
