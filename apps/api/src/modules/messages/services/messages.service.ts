import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  channelReads,
  channels,
  desc,
  eq,
  isNull,
  lt,
  messages,
  sql,
  type ChatDb,
  type MessageAttachment,
} from '@buzz-botmux/db';
import { WebSocket } from 'ws';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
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

@Injectable()
export class MessagesService implements OnModuleInit, ChatWsMessageIngress {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly messageMapper: MessageMapper,
    private readonly chatGateway: ChatWsGateway,
    private readonly events: EventEmitter2,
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
  }) {
    const { channelId, userId, orgId, preloaded, query } = params;
    const allowed = await this.channelAccess.channelForHistory(
      channelId,
      userId,
      orgId,
      query.directoryPreview === '1',
      preloaded,
    );
    if (!allowed) {
      throw new NotFoundException('Channel not found');
    }

    const limit = Math.min(Math.max(Number(query.limit || 50), 1), 100);
    const conditions = [
      eq(messages.channelId, channelId),
      isNull(messages.threadId),
      isNull(messages.deletedAt),
    ];

    if (query.before) {
      const beforeMs = Number(query.before);
      const beforeDate = Number.isFinite(beforeMs) ? new Date(beforeMs) : new Date(query.before);
      if (!Number.isNaN(beforeDate.getTime())) {
        conditions.push(
          query.beforeId && UUID_REGEX.test(query.beforeId)
            ? sql`(${messages.createdAt}, ${messages.id}) < (
                SELECT anchor.created_at, anchor.id FROM ${messages} AS anchor
                WHERE anchor.id = ${query.beforeId}::uuid AND anchor.channel_id = ${channelId}::uuid
              )`
            : lt(messages.createdAt, beforeDate),
        );
      }
    }

    const rowsDesc = await this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit + 1);

    const hasMore = rowsDesc.length > limit;
    const pageRows = (hasMore ? rowsDesc.slice(0, limit) : rowsDesc).reverse();

    return {
      messages: await this.messageMapper.formatMessagesWithReplyPreviews(channelId, pageRows, userId),
      hasMore,
      nextCursor: hasMore && pageRows[0] ? pageRows[0].createdAt.getTime() : null,
      nextCursorId: hasMore ? pageRows[0]?.id : undefined,
    };
  }

  async getMessage(messageId: string, userId: string, orgId: string | null) {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
    if (!row) throw new NotFoundException('Message not found');
    if (!(await this.channelAccess.channelForHistory(row.channelId, userId, orgId))) {
      throw new NotFoundException('Message not found');
    }
    const reactions = (await this.messageMapper.getReactionsForMessages([row.id])).get(row.id) || [];
    return { message: this.messageMapper.formatMessageRow(row, 0, reactions) };
  }

  async editMessage(messageId: string, userId: string, orgId: string | null, rawContent?: string) {
    const content = rawContent?.trim();
    if (!content) throw new BadRequestException('Content required');

    const [found] = await this.db
      .select({ msg: messages, ch: channels })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
    if (!found) throw new NotFoundException('Message not found');
    const { msg: existing, ch } = found;
    if (
      !(await this.channelAccess.canReadChannel(ch, userId)) ||
      !this.channelAccess.channelBelongsToOrg(ch, orgId)
    ) {
      throw new ForbiddenException('Forbidden');
    }
    if (existing.senderUserId && existing.senderUserId !== userId) {
      throw new ForbiddenException('Only the message author can edit this message');
    }

    const [updated] = await this.db
      .update(messages)
      .set({ content, updatedAt: new Date() })
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .returning();
    if (!updated) throw new NotFoundException('Message not found');

    const rx = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const dto = this.messageMapper.formatMessageRow(updated, 0, rx);
    void this.events
      .emitAsync(EventNames.MessageUpdated, new MessageUpdatedEvent(ch, dto))
      .catch((err) => console.error('[Api] Broadcast message update failed:', err));
    return { message: dto };
  }

  async deleteMessage(messageId: string, userId: string, orgId: string | null) {
    const [found] = await this.db
      .select({ msg: messages, ch: channels })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
    if (!found) throw new NotFoundException('Message not found');
    const { msg: existing, ch } = found;
    if (
      !(await this.channelAccess.canReadChannel(ch, userId)) ||
      !this.channelAccess.channelBelongsToOrg(ch, orgId)
    ) {
      throw new ForbiddenException('Forbidden');
    }
    if (existing.senderUserId && existing.senderUserId !== userId) {
      throw new ForbiddenException('Only the message author can delete this message');
    }

    const [deleted] = await this.db
      .update(messages)
      .set({ deletedAt: new Date() })
      .where(eq(messages.id, messageId))
      .returning();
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
      messageId,
      channelId,
      senderId: payloadSenderId,
      content,
      threadId,
      replyToId,
      attachments,
      mentions: rawMentions,
    } = payload;

    const failSend =
      messageId !== undefined
        ? (message: string) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'message.send_failed',
                  payload: { messageId, message },
                }),
              );
            }
          }
        : undefined;

    const structuredMentions: StructuredMentionPayload[] | undefined = Array.isArray(rawMentions)
      ? rawMentions
          .filter(
            (item): item is StructuredMentionPayload =>
              Boolean(
                item &&
                  typeof item === 'object' &&
                  typeof (item as { id?: unknown }).id === 'string' &&
                  (item as { id: string }).id.trim().length > 0,
              ),
          )
          .slice(0, 50)
          .map((item) => ({
            id: item.id.trim(),
            ...(item.role === 'agent' || item.role === 'human' ? { role: item.role } : {}),
            ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
          }))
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

    const storedThreadId = threadId?.toLowerCase() || null;
    const storedReplyToId = storedThreadId ? replyToId?.toLowerCase() || null : null;
    const storedAttachments = hasFiles ? attachments : null;

    const [channelRow] = await this.db
      .select()
      .from(channels)
      .where(eq(channels.id, channelId));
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

    const share = payload.shareToChannel === true && Boolean(storedThreadId);
    const closed =
      channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now());

    const { saved, reference } = closed
      ? { saved: undefined, reference: undefined }
      : await this.db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(messages)
            .values({
              id: messageId,
              channelId,
              threadId: storedThreadId,
              replyToId: storedReplyToId,
              senderUserId: senderId,
              content: trimmed,
              attachments: storedAttachments,
            })
            .onConflictDoNothing({ target: messages.id })
            .returning();
          if (!inserted || !share) return { saved: inserted, reference: undefined };
          const [ref] = await tx
            .insert(messages)
            .values({
              channelId,
              senderUserId: senderId,
              replyToId: inserted.id,
              content: `[View thread reply](#channel=${channelId}&message=${inserted.id})`,
            })
            .returning();
          return { saved: inserted, reference: ref };
        });

    if (!saved) {
      if (messageId === undefined) return;
      const [existing] = await this.db
        .select()
        .from(messages)
        .where(eq(messages.id, messageId));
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
      await this.db
        .update(channelReads)
        .set({ hidden: false })
        .where(eq(channelReads.channelId, channelId));
      await this.events.emitAsync(
        EventNames.ChannelUpdated,
        new ChannelUpdatedEvent(channelRow, {
          ...this.channelMapper.toChannelInfo(channelRow),
          archived: false,
          unreadCount: 1,
        }),
      );
    }
  }
}
