import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient, MessageAttachment } from '@bubai/db';
import { WebSocket } from 'ws';
import { MESSAGE_REPOSITORY, PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import {
  ChannelUpdatedEvent,
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  type ChannelRow,
  type StructuredMentionPayload,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AttachmentUrlPolicy } from '../../../common/security/attachment-url.policy.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import {
  ChatWsGateway,
  type ChatWsMessageIngress,
} from '../../../realtime/gateways/chat-ws.gateway.js';
import type {
  ChatWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { ListMessagesQueryDto } from '../dto/message.dto.js';
import { MessageMapper } from '../mappers/message.mapper.js';
import type { MessageRepository } from '../repositories/message.repository.interface.js';

@Injectable()
export class MessagesService implements OnModuleInit, ChatWsMessageIngress {
  constructor(
    @Inject(MESSAGE_REPOSITORY) private readonly messageRepo: MessageRepository,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly messageMapper: MessageMapper,
    private readonly chatGateway: ChatWsGateway,
    private readonly events: EventEmitter2,
    @Optional() @Inject(PRISMA_CLIENT) private readonly prisma?: ChatPrismaClient,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly attachmentUrlPolicy?: AttachmentUrlPolicy,
  ) {}

  onModuleInit(): void {
    this.chatGateway.registerIngress(this);
  }

  canReadChannel(channel: ChannelRow, userId?: string | null): Promise<boolean> {
    return this.channelAccess.canReadChannel(channel, userId);
  }

  channelBelongsToOrg(channel: ChannelRow, organizationId?: string | null): boolean {
    return this.channelAccess.channelBelongsToOrg(channel, organizationId);
  }

  async listChannelMessages(params: {
    channelId: string;
    userId: string;
    orgId: string | null;
    preloaded: ChannelRow | null;
    query: ListMessagesQueryDto;
    verifiedOrgId?: string | null;
  }) {
    const { channelId, userId, orgId, preloaded, query, verifiedOrgId } = params;
    const allowed = await this.channelAccess.channelForHistory(
      channelId,
      userId,
      orgId,
      query.directoryPreview === '1',
      preloaded,
      verifiedOrgId ? { verifiedOrgId } : undefined,
    );
    if (!allowed) {
      throw new NotFoundException('Channel not found');
    }

    const limit = Math.min(Math.max(Number(query.limit || 50), 1), 100);
    let beforeDate: Date | undefined;
    let beforeId: string | undefined;

    if (query.before) {
      const beforeMs = Number(query.before);
      const parsed = Number.isFinite(beforeMs) ? new Date(beforeMs) : new Date(query.before);
      if (!Number.isNaN(parsed.getTime())) {
        beforeDate = parsed;
        if (query.beforeId && UUID_REGEX.test(query.beforeId)) {
          beforeId = query.beforeId;
        }
      }
    }

    const rowsDesc = await this.messageRepo.listChannelRootMessages({
      channelId,
      limit: limit + 1,
      beforeDate,
      beforeId,
    });

    const hasMore = rowsDesc.length > limit;
    const pageRows = (hasMore ? rowsDesc.slice(0, limit) : rowsDesc).reverse();

    return {
      messages: await this.messageMapper.formatMessagesWithReplyPreviews(channelId, pageRows, userId, allowed.channel.organizationId ?? null),
      hasMore,
      nextCursor: hasMore && pageRows[0] ? pageRows[0].createdAt.getTime() : null,
      nextCursorId: hasMore ? pageRows[0]?.id : undefined,
    };
  }

  async getMessage(messageId: string, userId: string, orgId: string | null) {
    const row = await this.messageRepo.findActiveMessageById(messageId);
    if (!row) throw new NotFoundException('Message not found');
    const access = await this.channelAccess.channelForHistory(row.channelId, userId, orgId);
    if (!access) throw new NotFoundException('Message not found');
    const reactions = (await this.messageMapper.getReactionsForMessages([row.id])).get(row.id) || [];
    const [filtered] = await this.messageMapper.filterMessagesForViewer(
      access.channel.organizationId ?? null,
      userId,
      [this.messageMapper.formatMessageRow(row, 0, reactions)],
    );
    return { message: filtered };
  }

  async editMessage(
    messageId: string,
    userId: string,
    orgId: string | null,
    rawContent?: string,
    rawMentions?: StructuredMentionPayload[],
  ) {
    const content = rawContent?.trim();
    if (!content) throw new BadRequestException('Content required');

    const found = await this.messageRepo.findActiveMessageWithChannel(messageId);
    if (!found) throw new NotFoundException('Message not found');
    const { msg: existing, ch } = found;
    if (
      !(await this.channelAccess.canReadChannel(ch, userId)) ||
      !this.channelAccess.channelBelongsToOrg(ch, orgId)
    ) {
      throw new ForbiddenException('Forbidden');
    }
    if (!existing.senderUserId || existing.senderUserId !== userId) {
      throw new ForbiddenException({
        code: 'MESSAGE_EDIT_FORBIDDEN',
        message: 'Only the message author can edit this message',
      });
    }

    const nextAdapterMeta = this.messageMapper.resolveEditedAdapterMeta(
      existing.adapterMeta,
      content,
      rawMentions,
    );

    const updated = await this.messageRepo.updateActiveMessageContent(
      messageId,
      content,
      nextAdapterMeta,
    );
    if (!updated) throw new NotFoundException('Message not found');

    const rx = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const dto = this.messageMapper.formatMessageRow(updated, 0, rx);
    void this.events
      .emitAsync(EventNames.MessageUpdated, new MessageUpdatedEvent(ch, dto))
      .catch((err) => console.error('[Api] Broadcast message update failed:', err));
    return { message: dto };
  }

  async deleteMessage(messageId: string, userId: string, orgId: string | null) {
    const found = await this.messageRepo.findActiveMessageWithChannel(messageId);
    if (!found) throw new NotFoundException('Message not found');
    const { msg: existing, ch } = found;
    if (
      !(await this.channelAccess.canReadChannel(ch, userId)) ||
      !this.channelAccess.channelBelongsToOrg(ch, orgId)
    ) {
      throw new ForbiddenException('Forbidden');
    }
    if (existing.senderUserId) {
      if (existing.senderUserId !== userId) {
        throw new ForbiddenException('Only the message author can delete this message');
      }
    } else {
      const canDeleteSystemOrBot = await this.canDeleteBotOrBridgedMessage({
        senderAgentId: existing.senderAgentId ?? null,
        channel: ch,
        userId,
        orgId,
      });
      if (!canDeleteSystemOrBot) {
        throw new ForbiddenException({
          code: 'MESSAGE_DELETE_FORBIDDEN',
          message:
            'Only the bot owner, channel creator, or workspace admin can delete this message',
        });
      }
    }

    const deleted = await this.messageRepo.softDeleteMessage(messageId);
    if (!deleted) throw new NotFoundException('Message not found');

    void this.events
      .emitAsync(
        EventNames.MessageDeleted,
        new MessageDeletedEvent(ch, deleted.id, deleted.channelId, deleted.threadId),
      )
      .catch((err) => console.error('[Api] Broadcast message delete failed:', err));
    return { ok: true, id: deleted.id };
  }

  async handleWsMessageSend(params: {
    ws: GatewaySocket<ChatWsData>;
    payload: {
      messageId?: string;
      channelId: string;
      senderId: string;
      content: string;
      threadId?: string;
      replyToId?: string;
      shareToChannel?: boolean;
      attachments?: MessageAttachment[];
      mentions?: StructuredMentionPayload[];
    };
  }): Promise<void> {
    const { ws, payload } = params;
    const {
      messageId, channelId, senderId: payloadSenderId, content,
      threadId, replyToId, attachments, mentions: rawMentions,
    } = payload;

    const failSend =
      messageId !== undefined
        ? (message: string) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'message.send_failed', payload: { messageId, message } }));
            }
          }
        : undefined;

    const structuredMentions: StructuredMentionPayload[] | undefined =
      rawMentions !== undefined
        ? this.messageMapper.sanitizeStructuredMentions(rawMentions)
        : undefined;

    const senderId = (ws.data.authenticated && ws.data.userId) || payloadSenderId;
    if (messageId !== undefined && (typeof messageId !== 'string' || !UUID_REGEX.test(messageId))) {
      failSend?.('The message ID is invalid.');
      return;
    }

    const trimmed = content.trim();
    const hasFiles = Array.isArray(attachments) && attachments.length > 0;
    if (!trimmed && !hasFiles) {
      failSend?.('Enter a message or add an attachment.');
      return;
    }

    if (hasFiles) {
      const policy = this.attachmentUrlPolicy ?? new AttachmentUrlPolicy(this.config);
      const allUrlsSafe = attachments.every(
        (att) =>
          policy.isSafe(att?.url) &&
          (att?.previewUrl === undefined || policy.isSafe(att.previewUrl)) &&
          (att?.downloadUrl === undefined || policy.isSafe(att.downloadUrl)),
      );
      if (!allUrlsSafe) {
        failSend?.('Invalid attachment URL');
        return;
      }
    }

    const storedThreadId = threadId?.toLowerCase() || null;
    const hasReplyTo = replyToId !== undefined && replyToId !== null;
    const normalizedReplyTo = typeof replyToId === 'string' ? replyToId.trim().toLowerCase() : '';
    if (hasReplyTo && (typeof replyToId !== 'string' || (normalizedReplyTo && !UUID_REGEX.test(normalizedReplyTo)))) {
      failSend?.('The reply target message ID is invalid.');
      return;
    }
    const storedReplyToId = normalizedReplyTo || null;
    const storedAttachments = hasFiles ? attachments : null;

    const channelRow = await this.messageRepo.findChannelById(channelId);
    if (!channelRow) {
      failSend?.('This channel no longer exists.');
      return;
    }
    if (
      !this.channelAccess.channelBelongsToOrg(channelRow, ws.data.organizationId) ||
      !(await this.channelAccess.canReadChannel(channelRow, senderId))
    ) {
      failSend?.('Forbidden: this channel is unavailable.');
      return;
    }

    if (storedReplyToId) {
      const replyTarget =
        typeof this.messageRepo.findMessageById === 'function'
          ? await this.messageRepo.findMessageById(storedReplyToId)
          : typeof this.messageRepo.findActiveMessageById === 'function'
            ? await this.messageRepo.findActiveMessageById(storedReplyToId)
            : null;
      if (!replyTarget || replyTarget.deletedAt || replyTarget.channelId !== channelRow.id) {
        failSend?.('The replied message is unavailable in this channel.');
        return;
      }
    }

    const share = payload.shareToChannel === true && Boolean(storedThreadId);
    const closed =
      channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now());

    const { saved, reference } = closed
      ? { saved: undefined, reference: undefined }
      : await this.messageRepo.insertWsMessage({
          messageId,
          channelId,
          threadId: storedThreadId,
          replyToId: storedReplyToId,
          senderUserId: senderId,
          content: trimmed,
          attachments: storedAttachments,
          ...(structuredMentions && structuredMentions.length > 0
            ? { adapterMeta: { mentions: structuredMentions } }
            : {}),
          shareToChannel: share,
        });

    if (!saved) {
      if (messageId === undefined) return;
      const existing = await this.messageRepo.findMessageById(messageId);
      if (!existing) {
        failSend?.(
          closed ? 'This channel is archived.' : 'Could not send the message. Try again.',
        );
        return;
      }
      if (
        existing.channelId !== channelRow.id ||
        existing.senderUserId !== senderId ||
        existing.threadId !== storedThreadId ||
        existing.replyToId !== storedReplyToId ||
        (!existing.updatedAt &&
          (existing.content !== trimmed ||
            !isDeepStrictEqual(existing.attachments, storedAttachments)))
      ) {
        failSend?.('This message ID is already in use.');
        return;
      }
      if (existing.deletedAt) {
        failSend?.('This message was already sent and has since been deleted.');
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'message.created',
          payload: this.messageMapper.formatMessageRow(existing),
        }),
      );
      return;
    }

    const formattedSaved = this.messageMapper.formatMessageRow(saved);
    await this.events.emitAsync(
      EventNames.MessageCreated,
      new MessageCreatedEvent(channelRow, saved, formattedSaved, {
        dispatchAgents: true,
        notifyMobile: true,
        mentions: structuredMentions,
      }),
    );

    if (reference) {
      const formattedRef = this.messageMapper.formatMessageRow(reference);
      await this.events.emitAsync(
        EventNames.MessageCreated,
        new MessageCreatedEvent(channelRow, reference, formattedRef, {
          dispatchAgents: false,
          notifyMobile: false,
        }),
      );
    }

    if (channelRow.kind === 'dm') {
      await this.messageRepo.unhideChannelReads(channelId);
      await this.events.emitAsync(
        EventNames.ChannelUpdated,
        new ChannelUpdatedEvent(channelRow, {
          ...this.channelMapper.toChannelInfo(channelRow),
          archived: false,
        }),
      );
    }
  }

  private async canDeleteBotOrBridgedMessage(params: {
    senderAgentId: string | null; channel: ChannelRow; userId: string; orgId: string | null;
  }): Promise<boolean> {
    const { senderAgentId, channel, userId, orgId } = params;
    if (!userId) return false;
    if (channel.createdByUserId && channel.createdByUserId === userId) return true;
    if (!this.prisma) return false;
    if (senderAgentId && this.prisma.agentProfile?.findUnique) {
      const profile = await this.prisma.agentProfile.findUnique({
        where: { agentId: senderAgentId }, select: { ownerUserId: true },
      });
      if (profile?.ownerUserId && profile.ownerUserId === userId) return true;
    }
    if (this.prisma.user?.findUnique) {
      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
      if (user?.role === 'admin') return true;
    }
    const effectiveOrgId = channel.organizationId ?? orgId;
    if (effectiveOrgId && this.prisma.member?.findFirst) {
      const adminMember = await this.prisma.member.findFirst({
        where: { organizationId: effectiveOrgId, userId, role: { in: ['owner', 'admin'] } },
        select: { id: true },
      });
      if (adminMember) return true;
    }
    return false;
  }
}
