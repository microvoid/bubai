import type {
  MessageAttachment,
  MessageCardData,
  MessageReactionRecord,
  MessageRecord,
} from '@bubai/db';
import type { ChannelRow } from '../../../common/events/domain-events.js';

export type MessageTableRow = MessageRecord;
export type MessageReactionRow = MessageReactionRecord;

export interface ReplyPreviewRow {
  threadId: string;
  replyCount: number;
  reply: {
    id: string;
    channelId: string;
    threadId: string | null;
    replyToId: string | null;
    senderUserId: string | null;
    senderAgentId: string | null;
    content: string;
    card: MessageCardData | null;
    attachments: MessageAttachment[] | null;
    botmuxSessionId: string | null;
    createdAt: Date;
    updatedAt: Date | null;
    deletedAt: Date | null;
  };
}

export interface UnreadReplySummaryRow {
  threadId: string;
  unreadCount: number;
  firstUnreadId: string | null;
}

export interface MessageRepository {
  listChannelRootMessages(params: {
    channelId: string;
    limit: number;
    beforeDate?: Date;
    beforeId?: string;
  }): Promise<MessageTableRow[]>;

  findActiveMessageById(messageId: string): Promise<MessageTableRow | null>;

  findMessageById(messageId: string): Promise<MessageTableRow | null>;

  findActiveMessageWithChannel(
    messageId: string,
  ): Promise<{ msg: MessageTableRow; ch: ChannelRow } | null>;

  updateActiveMessageContent(
    messageId: string,
    content: string,
    adapterMeta?: Record<string, unknown> | null,
  ): Promise<MessageTableRow | null>;

  softDeleteMessage(messageId: string): Promise<MessageTableRow | null>;

  findChannelById(channelId: string): Promise<ChannelRow | null>;

  insertWsMessage(params: {
    messageId?: string;
    channelId: string;
    threadId: string | null;
    replyToId: string | null;
    senderUserId: string;
    content: string;
    attachments: MessageAttachment[] | null;
    adapterMeta?: Record<string, unknown> | null;
    shareToChannel: boolean;
  }): Promise<{ saved?: MessageTableRow; reference?: MessageTableRow }>;

  unhideChannelReads(channelId: string): Promise<void>;

  findThreadRoot(channelId: string, rootMessageId: string): Promise<MessageTableRow | null>;

  loadThreadDetailData(
    channelId: string,
    rootMessageId: string,
  ): Promise<{
    root: MessageTableRow | null;
    replies: MessageTableRow[];
    pinnedIds: string[];
    reactionRows: MessageReactionRow[];
    quotedMessages?: MessageTableRow[];
  }>;

  markThreadRead(
    channelId: string,
    rootMessageId: string,
    userId: string,
    now: Date,
  ): Promise<void>;

  getReactionsForMessages(messageIds: string[]): Promise<MessageReactionRow[]>;

  loadRootMessageEnrichments(params: {
    channelId: string;
    rootIds: string[];
    userId?: string;
    previewContentMaxChars: number;
    previewLimit: number;
  }): Promise<{
    replyRows: ReplyPreviewRow[];
    reactionRows: MessageReactionRow[];
    pinnedIds: string[];
    unreadReplyRows: UnreadReplySummaryRow[];
  }>;
}
