import type { ChannelRecord, ChatPrismaClient, MessageAttachment, MessageRecord } from '@bubai/db';
import { Injectable } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { MessageCreatedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import type { MessageMapper } from '../messages/mappers/message.mapper.js';
import type { UploadsService } from '../uploads/services/uploads.service.js';
import type { FeishuThreadIsolation } from './feishu-protocol.policy.js';
import type {
  InboundAttachmentPayload,
  InboundContextMessage,
} from './im-bridge-adapter.interface.js';

const MAX_CONTEXT_ATTACHMENT_MSG_IDS = 8;

type BridgeThreadDbClient = Pick<ChatPrismaClient, 'message'>;

@Injectable()
export class WorkshopBridgeThreadService {
  resolveBridgeThreadKey(params: {
    provider: string;
    externalChatId: string;
    externalThreadId?: string;
    externalRootId?: string;
    chatType?: 'dm' | 'group' | 'topic_group';
    syncMode?: string | null;
    threadIsolation: FeishuThreadIsolation;
  }): string | null {
    const { provider, externalChatId, externalThreadId, chatType, syncMode, threadIsolation } =
      params;
    const isTargetChannel = syncMode === 'target_channel';
    // DM continuous session (aligned with botmux p2pMode='chat'): never split a DM into an
    // isolated thread when a user opens a Feishu topic (thread_id/root_id) on a bot card.
    if (chatType === 'dm') {
      return isTargetChannel && threadIsolation !== 'channel'
        ? `${provider}:${externalChatId}:chat`
        : null;
    }
    // Group chat: only split on authoritative externalThreadId; bare externalRootId
    // (Feishu quote-bubble UI quirk) stays in the current session.
    if (isTargetChannel && threadIsolation !== 'channel') {
      if (externalThreadId) return `${provider}:${externalChatId}:thread:${externalThreadId}`;
      return `${provider}:${externalChatId}:chat`;
    }
    if (externalThreadId) return `${provider}:${externalChatId}:thread:${externalThreadId}`;
    return null;
  }

  async persistBridgeAttachments(params: {
    uploadsService?: UploadsService;
    attachments?: InboundAttachmentPayload[];
    channelId: string;
    organizationId: string | null;
    privateChannelId: string | null;
    uploadedByUserId: string | null;
  }): Promise<MessageAttachment[]> {
    const { uploadsService, attachments } = params;
    if (!uploadsService || !attachments?.length) return [];
    const stored: MessageAttachment[] = [];
    for (const att of attachments) {
      try {
        const saved = await uploadsService.storeServerUpload({
          file: {
            originalname: att.name,
            mimetype: att.mimeType,
            size: att.buffer.length,
            buffer: att.buffer,
          },
          channelId: params.channelId,
          organizationId: params.organizationId,
          privateChannelId: params.privateChannelId,
          uploadedByUserId: params.uploadedByUserId,
        });
        stored.push(saved);
      } catch {
        // Best-effort attachment persistence: do not fail whole inbound message
      }
    }
    return stored;
  }

  async ensureBridgeThreadAnchor(params: {
    prisma: BridgeThreadDbClient;
    locks: Map<string, Promise<string>>;
    channelId: string;
    channelRecord: ChannelRecord | null;
    events?: EventEmitter2;
    pendingEvents?: MessageCreatedEvent[];
    messageMapper?: MessageMapper;
    installationId: string;
    provider: string;
    externalChatId: string;
    externalChatName?: string;
    externalThreadId?: string;
    externalRootId?: string;
    externalParentId?: string;
    threadKey: string;
  }): Promise<string> {
    const lockKey = `${params.channelId}:${params.installationId}:${params.threadKey}`;
    const existingLock = params.locks.get(lockKey);
    if (existingLock) return existingLock;

    const task = (async () => {
      const rootId = params.externalRootId?.trim();
      const parentId = params.externalParentId?.trim();
      const extThreadId = params.externalThreadId?.trim();
      const isExternalThreadAnchor = params.threadKey.includes(':thread:');
      const matchesInstallation = (bridge: { installationId?: unknown } | undefined) => {
        const instId =
          typeof bridge?.installationId === 'string' && bridge.installationId.trim()
            ? bridge.installationId.trim()
            : null;
        return instId === null || instId === params.installationId;
      };

      if (isExternalThreadAnchor && (rootId || parentId || extThreadId) && params.prisma.message.findMany) {
        const recentMsgs = await params.prisma.message.findMany({
          where: { channelId: params.channelId, deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 200,
          select: { id: true, threadId: true, adapterMeta: true },
        });
        const findByExtMsgId = (targetId: string) =>
          recentMsgs.find((row) => {
            const bridge = (
              row.adapterMeta as { bridge?: { externalMessageId?: unknown; installationId?: unknown } } | null
            )?.bridge;
            return (
              matchesInstallation(bridge) &&
              typeof bridge?.externalMessageId === 'string' &&
              bridge.externalMessageId.trim() === targetId
            );
          });
        const matchedReply =
          (rootId ? findByExtMsgId(rootId) : undefined) ??
          (parentId ? findByExtMsgId(parentId) : undefined);
        if (matchedReply) {
          return matchedReply.threadId ?? matchedReply.id;
        }
        if (extThreadId) {
          const matchedThread = recentMsgs.find((row) => {
            const bridge = (
              row.adapterMeta as { bridge?: { externalThreadId?: unknown; installationId?: unknown } } | null
            )?.bridge;
            return (
              matchesInstallation(bridge) &&
              typeof bridge?.externalThreadId === 'string' &&
              bridge.externalThreadId.trim() === extThreadId
            );
          });
          if (matchedThread) {
            return matchedThread.threadId ?? matchedThread.id;
          }
        }
      }

      const candidates = params.prisma.message.findMany
        ? await params.prisma.message.findMany({
            where: { channelId: params.channelId, threadId: null, deletedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 200,
            select: { id: true, adapterMeta: true },
          })
        : [];
      const found = candidates.find((row) => {
        const bridge = (
          row.adapterMeta as {
            bridge?: { threadKey?: unknown; isThreadAnchor?: unknown; installationId?: unknown };
          } | null
        )?.bridge;
        return matchesInstallation(bridge) && bridge?.threadKey === params.threadKey;
      });
      if (found) return found.id;

      const label = params.externalChatName?.trim() || params.externalChatId;
      const threadSuffix = isExternalThreadAnchor ? ' · Thread' : '';
      const anchor = await params.prisma.message.create({
        data: {
          channelId: params.channelId,
          threadId: null,
          senderUserId: null,
          content: `[${params.provider}] ${label}${threadSuffix}`,
          adapterMeta: {
            bridge: {
              provider: params.provider,
              installationId: params.installationId,
              externalChatId: params.externalChatId,
              externalChatName: params.externalChatName ?? null,
              externalThreadId: isExternalThreadAnchor ? (params.externalThreadId ?? null) : null,
              externalRootId: isExternalThreadAnchor ? (params.externalRootId ?? null) : null,
              threadKey: params.threadKey,
              isolatedThread: true,
              isThreadAnchor: true,
            },
          },
        },
      });

      if (params.events && params.messageMapper && params.channelRecord) {
        const anchorRow = anchor as unknown as MessageRecord;
        const formatted = params.messageMapper.formatMessageRow(anchorRow);
        const evt = new MessageCreatedEvent(params.channelRecord, anchorRow, formatted, {
          dispatchAgents: false,
          notifyMobile: false,
          broadcast: true,
        });
        if (params.pendingEvents) params.pendingEvents.push(evt);
        else await params.events.emitAsync(EventNames.MessageCreated, evt);
      }

      return anchor.id;
    })();

    params.locks.set(lockKey, task);
    try {
      return await task;
    } finally {
      params.locks.delete(lockKey);
    }
  }

  async backfillBridgeContextMessages(params: {
    prisma: BridgeThreadDbClient;
    uploadsService?: UploadsService;
    events?: EventEmitter2;
    pendingEvents?: MessageCreatedEvent[];
    messageMapper?: MessageMapper;
    channelId: string;
    channelRecord: ChannelRecord | null;
    organizationId: string | null;
    privateChannelId: string | null;
    actorUserId: string | null;
    ownerExternalId: string;
    installationId: string;
    provider: string;
    externalChatId: string;
    externalParentId?: string;
    threadId: string | null;
    contextMessages?: InboundContextMessage[];
  }): Promise<string[]> {
    const contextMessages = params.contextMessages ?? [];
    const parentExtId = params.externalParentId?.trim();
    if (contextMessages.length === 0 && !parentExtId) return [];

    const existingRows = params.prisma.message.findMany
      ? await params.prisma.message.findMany({
          where: {
            channelId: params.channelId,
            threadId: params.threadId,
            deletedAt: null,
          },
          orderBy: { createdAt: 'desc' },
          take: 200,
          select: { id: true, adapterMeta: true, attachments: true },
        })
      : [];

    const existingByExternalId = new Map<string, { id: string; hasAttachments: boolean }>();
    for (const row of existingRows) {
      const extId = (row.adapterMeta as { bridge?: { externalMessageId?: unknown } } | null)?.bridge
        ?.externalMessageId;
      if (typeof extId === 'string' && extId.trim()) {
        const atts = Array.isArray(row.attachments) ? row.attachments : [];
        existingByExternalId.set(extId.trim(), { id: row.id, hasAttachments: atts.length > 0 });
      }
    }

    const quotedAttachmentIds: string[] = [];
    const otherAttachmentIds: string[] = [];
    const recordAttachmentId = (id: string, isQuoted?: boolean) => {
      if (isQuoted) quotedAttachmentIds.push(id);
      else otherAttachmentIds.push(id);
    };

    if (parentExtId) {
      const existingParent = existingByExternalId.get(parentExtId);
      if (existingParent?.hasAttachments) {
        quotedAttachmentIds.push(existingParent.id);
      }
    }

    for (const ctxMsg of contextMessages) {
      const existing = existingByExternalId.get(ctxMsg.externalMessageId);
      if (existing) {
        if (existing.hasAttachments) recordAttachmentId(existing.id, ctxMsg.isQuotedParent);
        continue;
      }

      const senderUserId = ctxMsg.senderExternalId
        ? params.ownerExternalId && ctxMsg.senderExternalId === params.ownerExternalId
          ? params.actorUserId
          : null
        : null;

      const storedAttachments = await this.persistBridgeAttachments({
        uploadsService: params.uploadsService,
        attachments: ctxMsg.attachments,
        channelId: params.channelId,
        organizationId: params.organizationId,
        privateChannelId: params.privateChannelId,
        uploadedByUserId: senderUserId ?? params.actorUserId,
      });

      const prefix = ctxMsg.senderName ? `[${ctxMsg.senderName}] ` : '';
      const body = ctxMsg.content.trim() || (storedAttachments.length > 0 ? '[附件]' : '');
      if (!body && storedAttachments.length === 0) continue;

      const created = await params.prisma.message.create({
        data: {
          channelId: params.channelId,
          threadId: params.threadId,
          senderUserId,
          content: `${prefix}${body}`,
          ...(storedAttachments.length > 0 ? { attachments: storedAttachments as never } : {}),
          adapterMeta: {
            bridge: {
              provider: params.provider,
              installationId: params.installationId,
              externalChatId: params.externalChatId,
              externalMessageId: ctxMsg.externalMessageId,
              senderExternalId: ctxMsg.senderExternalId ?? null,
              senderName: ctxMsg.senderName ?? null,
              backfilled: true,
              ...(ctxMsg.isQuotedParent ? { isQuotedParent: true } : {}),
            },
          },
        },
      });

      existingByExternalId.set(ctxMsg.externalMessageId, {
        id: created.id,
        hasAttachments: storedAttachments.length > 0,
      });
      if (storedAttachments.length > 0) {
        recordAttachmentId(created.id, ctxMsg.isQuotedParent);
      }

      if (params.events && params.messageMapper && params.channelRecord) {
        const msgRow = created as unknown as MessageRecord;
        const formatted = params.messageMapper.formatMessageRow(msgRow);
        const evt = new MessageCreatedEvent(params.channelRecord, msgRow, formatted, {
          dispatchAgents: false,
          notifyMobile: false,
          broadcast: true,
        });
        if (params.pendingEvents) params.pendingEvents.push(evt);
        else await params.events.emitAsync(EventNames.MessageCreated, evt);
      }
    }

    return [...new Set([...quotedAttachmentIds, ...[...otherAttachmentIds].reverse()])].slice(
      0,
      MAX_CONTEXT_ATTACHMENT_MSG_IDS,
    );
  }
}
