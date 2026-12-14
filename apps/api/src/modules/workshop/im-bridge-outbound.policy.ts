import path from 'node:path';
import type { ChatPrismaClient } from '@bubai/db';
import { Injectable } from '@nestjs/common';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import {
  MAX_FEISHU_OUTBOUND_FILE_BYTES,
  MAX_FEISHU_OUTBOUND_MEDIA_COUNT,
} from './feishu-media.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type { ImBridgePlatform, OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

interface StoredMessageAttachment {
  name?: unknown;
  mimeType?: unknown;
  size?: unknown;
  durationMs?: unknown;
  url?: unknown;
}

interface ActiveTurnContextShape {
  botId?: unknown;
  threadId?: unknown;
  agentRequestId?: unknown;
  triggerMessageId?: unknown;
  startedAt?: unknown;
}

export interface OutboundUploadAuthRecord {
  storedName: string;
  objectKey: string | null;
  mimeType: string;
  originalName: string | null;
  size: number | null;
  organizationId: string | null;
  privateChannelId: string | null;
  channelId: string | null;
}

@Injectable()
export class ImBridgeOutboundPolicy {
  static mergeOutboundBridgeMeta(
    existingAdapterMeta: unknown,
    bridgePatch: {
      provider: ImBridgePlatform;
      installationId: string;
      externalChatId: string;
      externalMessageId: string;
      externalThreadId?: string;
      proactive?: boolean;
    },
  ): Record<string, unknown> {
    const existingMeta =
      existingAdapterMeta && typeof existingAdapterMeta === 'object'
        ? (existingAdapterMeta as Record<string, unknown>)
        : {};
    const existingBridge =
      existingMeta.bridge && typeof existingMeta.bridge === 'object'
        ? (existingMeta.bridge as Record<string, unknown>)
        : {};
    return {
      ...existingMeta,
      bridge: {
        ...existingBridge,
        provider: bridgePatch.provider,
        installationId: bridgePatch.installationId,
        externalChatId: bridgePatch.externalChatId,
        externalMessageId: bridgePatch.externalMessageId,
        ...(bridgePatch.externalThreadId ? { externalThreadId: bridgePatch.externalThreadId } : {}),
        ...(bridgePatch.proactive ? { proactive: true } : {}),
      },
    };
  }

  private static isBackfilledBridgeMeta(adapterMeta: unknown): boolean {
    return (adapterMeta as { bridge?: { backfilled?: unknown } } | null)?.bridge?.backfilled === true;
  }

  private static async findLatestBridgedInboundId(
    prisma: ChatPrismaClient,
    channelId: string,
    threadId: string | null,
  ): Promise<string | null> {
    if (typeof prisma.message?.findMany !== 'function') return null;
    const rows = await prisma.message.findMany({
      where: {
        channelId,
        threadId,
        deletedAt: null,
        senderAgentId: null,
      },
      orderBy: { createdAt: 'desc' },
      take: 40,
      select: { id: true, adapterMeta: true },
    });
    const bridged = rows.filter((r) => Boolean(FeishuProtocol.extractExternalMessageId(r.adapterMeta)));
    if (bridged.length === 0) return null;
    const primary = bridged.find((r) => !ImBridgeOutboundPolicy.isBackfilledBridgeMeta(r.adapterMeta));
    return (primary ?? bridged[0])?.id ?? null;
  }

  private static async findActiveTurnTriggerId(
    prisma: ChatPrismaClient,
    channelId: string,
    threadId: string | null,
    senderId?: string,
  ): Promise<{ foundTurn: boolean; triggerId: string | null }> {
    if (!senderId) return { foundTurn: false, triggerId: null };
    if (typeof prisma.asyncAgentTurn?.findMany === 'function') {
      const activeRows = await prisma.asyncAgentTurn
        .findMany({
          where: { channelId, settledSilently: false },
          select: { id: true, context: true },
        })
        .catch(() => []);
      const matching = activeRows
        .map((r) => (r.context && typeof r.context === 'object' ? (r.context as ActiveTurnContextShape) : null))
        .filter((ctx): ctx is ActiveTurnContextShape => {
          if (!ctx || ctx.botId !== senderId) return false;
          const ctxThread = typeof ctx.threadId === 'string' && ctx.threadId.trim() ? ctx.threadId.trim() : null;
          return ctxThread === threadId;
        })
        .sort((a, b) => Number(b.startedAt ?? 0) - Number(a.startedAt ?? 0));
      if (matching.length > 0) {
        const ctx = matching[0]!;
        const triggerId =
          (typeof ctx.agentRequestId === 'string' && ctx.agentRequestId.trim()) ||
          (typeof ctx.triggerMessageId === 'string' && ctx.triggerMessageId.trim()) ||
          null;
        return { foundTurn: true, triggerId };
      }
    }
    if (typeof prisma.message?.findFirst === 'function') {
      const running = await prisma.message
        .findFirst({
          where: {
            channelId,
            threadId,
            senderAgentId: senderId,
            deletedAt: null,
            card: { path: ['status'], equals: 'running' },
          },
          orderBy: { createdAt: 'desc' },
          select: { agentRequestId: true, card: true },
        })
        .catch(() => null);
      if (running) {
        const cardTrig =
          running.card &&
          typeof running.card === 'object' &&
          typeof (running.card as { triggerMessageId?: unknown }).triggerMessageId === 'string'
            ? (running.card as { triggerMessageId: string }).triggerMessageId.trim()
            : '';
        return { foundTurn: true, triggerId: running.agentRequestId || cardTrig || null };
      }
    }
    return { foundTurn: false, triggerId: null };
  }

  static extractCardTriggerId(card: unknown): string {
    return card &&
      typeof card === 'object' &&
      typeof (card as { triggerMessageId?: unknown }).triggerMessageId === 'string'
      ? (card as { triggerMessageId: string }).triggerMessageId.trim()
      : '';
  }

  static async resolveOutboundTrigger(params: {
    prisma: ChatPrismaClient;
    channelId: string;
    agentMsg: {
      agentRequestId?: string | null;
      card?: unknown;
      threadId?: string | null;
      replyToId?: string | null;
      adapterMeta?: unknown;
    } | null;
    senderId?: string;
  }): Promise<{ triggerMessageId: string | null; isOwnTurn: boolean }> {
    const explicit =
      params.agentMsg?.agentRequestId ||
      ImBridgeOutboundPolicy.extractCardTriggerId(params.agentMsg?.card) ||
      null;
    if (explicit) return { triggerMessageId: explicit, isOwnTurn: true };
    const fallback = await ImBridgeOutboundPolicy.resolveStandaloneTriggerMessageId({
      prisma: params.prisma,
      channelId: params.channelId,
      threadId: params.agentMsg?.threadId ?? null,
      replyToId: params.agentMsg?.replyToId ?? null,
      senderId: params.senderId,
      adapterMeta: params.agentMsg?.adapterMeta,
    });
    return { triggerMessageId: fallback, isOwnTurn: false };
  }

  /**
   * Resolves the bridged trigger message ID for standalone/auxiliary bot messages
   * (e.g. `bub chat post --file ...` or scheduled posts without `agentRequestId` / `card.triggerMessageId`)
   * while preserving strict cross-chat, cross-thread, and native-turn isolation.
   */
  static async resolveStandaloneTriggerMessageId(params: {
    prisma: ChatPrismaClient;
    channelId: string;
    threadId?: string | null;
    replyToId?: string | null;
    senderId?: string;
    adapterMeta?: unknown;
  }): Promise<string | null> {
    const { prisma, channelId, senderId } = params;
    if ((params.adapterMeta as { silent?: unknown } | null)?.silent === true) return null;

    if (params.replyToId && typeof prisma.message?.findUnique === 'function') {
      const replied = await prisma.message
        .findUnique({
          where: { id: params.replyToId },
          select: { id: true, channelId: true, deletedAt: true, adapterMeta: true },
        })
        .catch(() => null);
      if (
        replied &&
        replied.channelId === channelId &&
        !replied.deletedAt &&
        FeishuProtocol.extractExternalMessageId(replied.adapterMeta)
      ) {
        return replied.id;
      }
    }

    const normalizedThreadId = params.threadId?.trim() || null;
    const activeTurn = await ImBridgeOutboundPolicy.findActiveTurnTriggerId(
      prisma,
      channelId,
      normalizedThreadId,
      senderId,
    );
    if (activeTurn.foundTurn && activeTurn.triggerId) {
      if (typeof prisma.message?.findUnique !== 'function') return null;
      const trig = await prisma.message
        .findUnique({
          where: { id: activeTurn.triggerId },
          select: { id: true, adapterMeta: true },
        })
        .catch(() => null);
      // If the active turn was triggered by a native (non-bridged) BubAI message, stop here
      // so native turns inside previously bridged threads never leak auxiliary posts to Feishu.
      return trig && FeishuProtocol.extractExternalMessageId(trig.adapterMeta) ? trig.id : null;
    }

    if (normalizedThreadId) {
      return ImBridgeOutboundPolicy.findLatestBridgedInboundId(prisma, channelId, normalizedThreadId);
    }

    // Top-level standalone posts with no active bridged turn only route on dedicated 1:1 bridge channels.
    const ch =
      typeof prisma.channel?.findUnique === 'function'
        ? await prisma.channel.findUnique({ where: { id: channelId }, select: { kind: true } }).catch(() => null)
        : null;
    if (ch?.kind === 'bridge') {
      return ImBridgeOutboundPolicy.findLatestBridgedInboundId(prisma, channelId, null);
    }
    return null;
  }

  static async loadOutboundAttachments(params: {
    prisma: ChatPrismaClient;
    storage?: UploadStorage;
    rawAttachments: unknown;
    authorizeUpload?: (upload: OutboundUploadAuthRecord | null, storedName: string) => Promise<void> | void;
  }): Promise<OutboundAttachmentPayload[]> {
    const { prisma, storage, rawAttachments, authorizeUpload } = params;
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
    if (!storage && !authorizeUpload) return [];
    const results: OutboundAttachmentPayload[] = [];
    for (const item of rawAttachments.slice(0, MAX_FEISHU_OUTBOUND_MEDIA_COUNT)) {
      if (!item || typeof item !== 'object') {
        if (authorizeUpload) await authorizeUpload(null, '');
        continue;
      }
      const att = item as StoredMessageAttachment;
      const url = typeof att.url === 'string' ? att.url.trim() : '';
      const match = /\/api\/uploads\/([^?#]+)$/.exec(url);
      if (!match?.[1]) {
        if (authorizeUpload) await authorizeUpload(null, '');
        continue;
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(match[1]);
      } catch {
        if (authorizeUpload) await authorizeUpload(null, '');
        continue;
      }
      if (
        decodedPath.includes('\0') ||
        decodedPath.includes('\\') ||
        decodedPath.split('/').some((seg) => seg === '..' || seg === '.')
      ) {
        if (authorizeUpload) await authorizeUpload(null, '');
        continue;
      }
      const storedName = path.basename(decodedPath);
      if (!storedName || storedName === '.' || storedName === '..') {
        if (authorizeUpload) await authorizeUpload(null, '');
        continue;
      }
      const meta = (await prisma.upload?.findUnique?.({
        where: { storedName },
        select: {
          storedName: true,
          objectKey: true,
          mimeType: true,
          originalName: true,
          size: true,
          organizationId: true,
          privateChannelId: true,
          channelId: true,
        },
      })) as OutboundUploadAuthRecord | null | undefined;
      if (authorizeUpload) {
        await authorizeUpload(meta ?? null, storedName);
      }
      if (!storage) continue;
      const readRes = await storage.get(storedName, undefined, meta?.objectKey).catch(() => null);
      if (!readRes?.stream) continue;
      const chunks: Buffer[] = [];
      let total = 0;
      let oversized = false;
      for await (const chunk of readRes.stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_FEISHU_OUTBOUND_FILE_BYTES) {
          oversized = true;
          readRes.stream.destroy();
          break;
        }
        chunks.push(buf);
      }
      if (oversized || total === 0) continue;
      const durationMs =
        typeof att.durationMs === 'number' && Number.isFinite(att.durationMs) && att.durationMs > 0
          ? Math.round(att.durationMs)
          : undefined;
      results.push({
        name: (typeof att.name === 'string' && att.name.trim()) || meta?.originalName || storedName,
        mimeType:
          (typeof att.mimeType === 'string' && att.mimeType.trim()) ||
          meta?.mimeType ||
          'application/octet-stream',
        size: total,
        ...(durationMs ? { durationMs } : {}),
        buffer: Buffer.concat(chunks),
      });
    }
    return results;
  }
}
