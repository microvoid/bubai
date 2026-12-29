import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { AuthService } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { ConversationHistoryPolicy } from '../policies/conversation-history.policy.js';

export const MAX_CHANNEL_CANVAS_CHARS = 2_000;
export const MAX_CHANNEL_PINS = 5;
export const MAX_CHANNEL_PIN_CHARS = 400;
export const MAX_THREAD_SUMMARY_CHARS = 240;

const NO_REPLY_SENTINEL = '[[NO_REPLY]]';

export interface ChannelSharedContextPin {
  id: string;
  sender: string;
  senderId?: string;
  role: 'human' | 'agent';
  content: string;
  createdAt?: number;
  threadId?: string | null;
}

export interface ChannelSharedContext {
  canvas?: {
    content: string;
    revision: number;
    truncated?: boolean;
  };
  pins?: ChannelSharedContextPin[];
  totalPinsCount?: number;
}

export interface ThreadBranchDigest {
  threadId: string;
  replyCount: number;
  lastActiveAt: number;
  lastSender?: string;
  summary?: string;
  attachmentCount: number;
}

function cleanSingleLineSummary(raw: string, maxChars: number): string {
  const withoutCodeFence = raw.replace(/```[\s\S]*?```/g, (block) => {
    const firstLine = block
      .replace(/^```[^\n]*\n?/, '')
      .replace(/```$/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine ? `[code: ${firstLine.slice(0, 60)}]` : '[code]';
  });
  const lines = withoutCodeFence
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*[-*+]\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line));
  const joined = lines.slice(0, 2).join(' · ').replace(/\s+/g, ' ').trim();
  if (!joined) return '';
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(16, maxChars - 1))}…`;
}

function extractDeterministicThreadSummary(params: {
  repliesAsc: ReadonlyArray<{
    id: string;
    sender: string;
    role: 'human' | 'agent';
    content: string;
    messageKind?: 'final' | 'auxiliary' | 'progress';
    pinned?: boolean;
    attachmentCount?: number;
  }>;
  maxChars?: number;
}): string | undefined {
  const maxChars = params.maxChars ?? MAX_THREAD_SUMMARY_CHARS;
  const meaningful = params.repliesAsc.filter((item) => {
    if (item.messageKind === 'progress') return false;
    const trimmed = item.content.trim();
    if (!trimmed || trimmed === NO_REPLY_SENTINEL) {
      return Boolean(item.attachmentCount && item.attachmentCount > 0);
    }
    return true;
  });
  if (meaningful.length === 0) return undefined;

  // Priority: latest pinned reply in thread > latest final agent conclusion > latest meaningful reply.
  const latestPinned = [...meaningful].reverse().find((item) => item.pinned && item.content.trim().length > 0);
  const latestFinalAgent = [...meaningful]
    .reverse()
    .find((item) => item.role === 'agent' && item.messageKind !== 'auxiliary' && item.content.trim().length > 0);
  const chosen = latestPinned ?? latestFinalAgent ?? meaningful[meaningful.length - 1]!;

  const prefix = chosen.pinned ? `[置顶结论 · ${chosen.sender}] ` : `[${chosen.sender}] `;
  const headline = cleanSingleLineSummary(chosen.content, Math.max(32, maxChars - prefix.length));
  if (headline) {
    return `${prefix}${headline}`;
  }
  if (chosen.attachmentCount && chosen.attachmentCount > 0) {
    return `${prefix}附带 ${chosen.attachmentCount} 个附件`;
  }
  return undefined;
}

function truncateTextWithHint(content: string, maxChars: number, hint: string): { text: string; truncated: boolean } {
  if (content.length <= maxChars) return { text: content, truncated: false };
  const suffix = `… [${hint}]`;
  const headLen = maxChars > suffix.length + 16 ? maxChars - suffix.length : maxChars;
  return { text: `${content.slice(0, headLen)}${suffix}`, truncated: true };
}

@Injectable()
export class ChannelSharedContextService {
  static extractThreadSummary = extractDeterministicThreadSummary;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly authService?: AuthService,
  ) {}

  async buildChannelContext(params: {
    channelId: string;
    botNameMap: Map<string, string>;
    knownAgents?: readonly ResolvedAgent[];
    maxCanvasChars?: number;
    maxPins?: number;
  }): Promise<ChannelSharedContext | undefined> {
    const { channelId, botNameMap } = params;
    const maxCanvasChars = params.maxCanvasChars ?? MAX_CHANNEL_CANVAS_CHARS;
    const maxPins = params.maxPins ?? MAX_CHANNEL_PINS;

    const [canvasRow, pinRows] = await Promise.all([
      typeof this.prisma.channelCanvas?.findUnique === 'function'
        ? this.prisma.channelCanvas.findUnique({ where: { channelId } })
        : Promise.resolve(null),
      typeof this.prisma.messagePin?.findMany === 'function'
        ? this.prisma.messagePin.findMany({
            where: { channelId },
            orderBy: { pinnedAt: 'desc' },
            take: Math.max(maxPins * 2, 12),
          })
        : Promise.resolve([]),
    ]);

    let canvas: ChannelSharedContext['canvas'];
    const rawCanvas = canvasRow?.content?.trim() ?? '';
    if (rawCanvas.length > 0 && canvasRow) {
      const { text, truncated } = truncateTextWithHint(
        rawCanvas,
        maxCanvasChars,
        '完整画布请运行 bub chat canvas',
      );
      canvas = {
        content: text,
        revision: canvasRow.revision,
        ...(truncated ? { truncated: true } : {}),
      };
    }

    let pins: ChannelSharedContextPin[] | undefined;
    let totalPinsCount: number | undefined;
    if (pinRows.length > 0) {
      const pinIds = pinRows.map((p) => p.messageId);
      const msgRows = (await this.prisma.message.findMany({
        where: { channelId, id: { in: pinIds }, deletedAt: null },
      })) as unknown as MessageRow[];
      const msgById = new Map(msgRows.map((m) => [m.id, m]));
      const validPinnedRows = pinRows
        .map((p) => msgById.get(p.messageId))
        .filter((m): m is MessageRow => Boolean(m))
        .filter(
          (m) =>
            m.card?.status !== 'running' &&
            !ConversationHistoryPolicy.isConversationNoiseRow(m) &&
            m.content.trim() !== NO_REPLY_SENTINEL,
        );

      totalPinsCount = validPinnedRows.length;
      if (validPinnedRows.length > 0) {
        const sliced = validPinnedRows.slice(0, maxPins);
        const userNameMap = await this.loadUserNameMap(sliced);
        pins = sliced.map((m) => {
          const senderId = m.senderAgentId || m.senderUserId || undefined;
          const sender = m.senderAgentId
            ? botNameMap.get(m.senderAgentId) || m.senderAgentId
            : userNameMap.get(m.senderUserId || '') || m.senderUserId || 'User';
          const { text } = truncateTextWithHint(
            m.content.trim(),
            MAX_CHANNEL_PIN_CHARS,
            `完整内容请运行 bub chat read ${m.id} --json`,
          );
          const createdAt = ConversationHistoryPolicy.toTimestampMs(m.createdAt);
          return {
            id: m.id,
            sender,
            ...(senderId ? { senderId } : {}),
            role: m.senderAgentId ? ('agent' as const) : ('human' as const),
            content: text,
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(m.threadId ? { threadId: m.threadId } : {}),
          };
        });
      }
    }

    if (!canvas && (!pins || pins.length === 0)) {
      return undefined;
    }
    return {
      ...(canvas ? { canvas } : {}),
      ...(pins && pins.length > 0 ? { pins } : {}),
      ...(totalPinsCount && totalPinsCount > (pins?.length ?? 0) ? { totalPinsCount } : {}),
    };
  }

  async buildThreadBranchDigests(params: {
    channelId: string;
    threadRootIds: readonly string[];
    botNameMap: Map<string, string>;
    isolatedRootIds?: ReadonlySet<string>;
  }): Promise<Map<string, ThreadBranchDigest>> {
    const result = new Map<string, ThreadBranchDigest>();
    const filteredIds = [...new Set(params.threadRootIds)].filter(
      (id) => id && !params.isolatedRootIds?.has(id),
    );
    if (filteredIds.length === 0 || typeof this.prisma.message?.findMany !== 'function') {
      return result;
    }

    const pinnedRows =
      typeof this.prisma.messagePin?.findMany === 'function'
        ? await this.prisma.messagePin.findMany({
            where: { channelId: params.channelId },
            select: { messageId: true },
          })
        : [];
    const pinnedIds = new Set(pinnedRows.map((p) => p.messageId));

    // Fetch up to 12 latest replies PER thread (plus any pinned replies) so a single
    // high-volume hotspot thread can never starve sibling threads out of branch summaries.
    let replyRowsRaw: unknown[];
    if (typeof this.prisma.$queryRaw === 'function') {
      const valuesSql = Prisma.join(filteredIds.map((id) => Prisma.sql`(${id}::uuid)`));
      const perThreadTop = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        WITH target_threads(thread_id) AS (VALUES ${valuesSql})
        SELECT m.id::text AS id
        FROM target_threads tt
        CROSS JOIN LATERAL (
          SELECT id
          FROM messages
          WHERE channel_id = ${params.channelId}::uuid
            AND thread_id = tt.thread_id
            AND deleted_at IS NULL
          ORDER BY created_at DESC
          LIMIT 12
        ) m
      `);
      const candidateIds = new Set<string>(perThreadTop.map((r) => r.id));
      for (const pinId of pinnedIds) candidateIds.add(pinId);
      replyRowsRaw =
        candidateIds.size > 0
          ? await this.prisma.message.findMany({
              where: {
                channelId: params.channelId,
                threadId: { in: filteredIds },
                id: { in: [...candidateIds] },
                deletedAt: null,
              },
              orderBy: { createdAt: 'desc' },
            })
          : [];
    } else {
      const batches = await Promise.all(
        filteredIds.map((threadId) =>
          this.prisma.message.findMany({
            where: { channelId: params.channelId, threadId, deletedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 12,
          }),
        ),
      );
      replyRowsRaw = batches.flat();
    }

    const replyRows = replyRowsRaw as unknown as MessageRow[];
    if (replyRows.length === 0) return result;

    const userNameMap = await this.loadUserNameMap(replyRows);
    const byThread = new Map<string, MessageRow[]>();
    for (const row of replyRows) {
      if (!row.threadId) continue;
      if (row.card?.status === 'running' || ConversationHistoryPolicy.isConversationNoiseRow(row)) {
        continue;
      }
      if (row.content.trim() === NO_REPLY_SENTINEL && !(Array.isArray(row.attachments) && row.attachments.length > 0)) {
        continue;
      }
      const list = byThread.get(row.threadId) ?? [];
      list.push(row);
      byThread.set(row.threadId, list);
    }

    for (const [threadId, rowsDesc] of byThread.entries()) {
      const rowsAsc = [...rowsDesc].sort(ConversationHistoryPolicy.compareRowsByEffectiveTimeAsc);
      let attachmentCount = 0;
      const mapped = rowsAsc.map((row) => {
        const atts = Array.isArray(row.attachments) ? row.attachments.length : 0;
        attachmentCount += atts;
        const sender = row.senderAgentId
          ? params.botNameMap.get(row.senderAgentId) || row.senderAgentId
          : userNameMap.get(row.senderUserId || '') || row.senderUserId || 'User';
        return {
          id: row.id,
          sender,
          role: row.senderAgentId ? ('agent' as const) : ('human' as const),
          content: row.content,
          messageKind: ConversationHistoryPolicy.extractMessageKind(row.adapterMeta),
          pinned: pinnedIds.has(row.id),
          attachmentCount: atts,
        };
      });
      const latest = rowsAsc[rowsAsc.length - 1]!;
      const latestMapped = mapped[mapped.length - 1]!;
      const lastActiveAt = ConversationHistoryPolicy.effectiveRowTimeMs(latest);
      const summary = extractDeterministicThreadSummary({ repliesAsc: mapped });
      result.set(threadId, {
        threadId,
        replyCount: rowsAsc.length,
        lastActiveAt,
        lastSender: latestMapped.sender,
        ...(summary ? { summary } : {}),
        attachmentCount,
      });
    }

    return result;
  }

  async enrichMainChannelThreadDigests(params: {
    channelId: string;
    historyMessages: Array<{
      id?: string;
      threadReplyCount?: number;
      threadSummary?: string;
      threadLastActiveAt?: number;
    }>;
    scopedRawHistoryRows: ReadonlyArray<{ row: MessageRow }>;
    botNameMap: Map<string, string>;
  }): Promise<void> {
    const threadedIds = params.historyMessages
      .filter((item): item is typeof item & { id: string } => Boolean(item.id && item.threadReplyCount && item.threadReplyCount > 0))
      .map((item) => item.id);
    if (threadedIds.length === 0) return;

    const isolatedRootIds = new Set(
      params.scopedRawHistoryRows
        .filter(({ row }) => ConversationHistoryPolicy.isIsolatedBridgeThread(row))
        .map(({ row }) => row.id),
    );
    const digests = await this.buildThreadBranchDigests({
      channelId: params.channelId,
      threadRootIds: threadedIds,
      botNameMap: params.botNameMap,
      isolatedRootIds,
    });
    for (const item of params.historyMessages) {
      const digest = item.id ? digests.get(item.id) : undefined;
      if (digest?.summary) item.threadSummary = digest.summary;
      if (digest?.lastActiveAt) item.threadLastActiveAt = digest.lastActiveAt;
    }
  }

  private async loadUserNameMap(rows: readonly MessageRow[]): Promise<Map<string, string>> {
    const userIds = [
      ...new Set(
        rows
          .map((r) => r.senderUserId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    ];
    if (userIds.length === 0 || typeof this.prisma.user?.findMany !== 'function') {
      return new Map();
    }
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true },
    });
    return new Map(
      users.map((u) => [
        u.id,
        this.authService
          ? this.authService.resolveDisplayName(u.name, u.email)
          : (u.name || u.email || u.id),
      ]),
    );
  }
}
