import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { MESSAGE_REPOSITORY } from '../../../common/constants/injection-tokens.js';
import { MessageMapper } from '../mappers/message.mapper.js';
import type { MessageRepository } from '../repositories/message.repository.interface.js';

@Injectable()
export class ThreadsService {
  constructor(
    @Inject(MESSAGE_REPOSITORY) private readonly messageRepo: MessageRepository,
    private readonly messageMapper: MessageMapper,
  ) {}

  async getThreadPreview(channelId: string, rootMessageId: string, userId: string) {
    const root = await this.messageRepo.findThreadRoot(channelId, rootMessageId);
    if (!root) throw new NotFoundException('Thread root not found');

    const [{ replyCount, replyPreviews, unreadReplyCount }] =
      await this.messageMapper.formatMessagesWithReplyPreviews(channelId, [root], userId);
    return { replyCount, replyPreviews, unreadReplyCount: unreadReplyCount ?? 0 };
  }

  async getThreadDetail(channelId: string, rootMessageId: string) {
    const { root, replies, pinnedIds } = await this.messageRepo.loadThreadDetailData(
      channelId,
      rootMessageId,
    );
    if (!root) throw new NotFoundException('Thread root not found');

    const reactionMap = await this.messageMapper.getReactionsForMessages([
      root.id,
      ...replies.map((r) => r.id),
    ]);
    const pinned = new Set(pinnedIds);

    return {
      root: this.messageMapper.formatMessageRow(
        root,
        replies.length,
        reactionMap.get(root.id) || [],
        pinned.has(root.id),
      ),
      replies: replies.map((r) =>
        this.messageMapper.formatMessageRow(r, 0, reactionMap.get(r.id) || [], pinned.has(r.id)),
      ),
    };
  }

  async markThreadRead(channelId: string, rootMessageId: string, userId: string) {
    const now = new Date();
    await this.messageRepo.markThreadRead(channelId, rootMessageId, userId, now);
    return { ok: true, channelId, rootMessageId, userId, lastReadAt: now.getTime() };
  }
}
