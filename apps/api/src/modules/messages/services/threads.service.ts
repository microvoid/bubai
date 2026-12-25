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

  async getThreadPreview(channelId: string, rootMessageId: string, userId: string, orgId: string | null = null) {
    const root = await this.messageRepo.findThreadRoot(channelId, rootMessageId);
    if (!root) throw new NotFoundException('Thread root not found');

    const [{ replyCount, replyPreviews, unreadReplyCount }] =
      await this.messageMapper.formatMessagesWithReplyPreviews(channelId, [root], userId, orgId);
    return { replyCount, replyPreviews, unreadReplyCount: unreadReplyCount ?? 0 };
  }

  async getThreadDetail(channelId: string, rootMessageId: string, userId?: string, orgId: string | null = null) {
    const startedAt = performance.now();
    const { root, replies, pinnedIds, reactionRows, quotedMessages = [] } =
      await this.messageRepo.loadThreadDetailData(channelId, rootMessageId);
    if (!root) throw new NotFoundException('Thread root not found');

    const reactionMap = new Map<string, Array<{ emoji: string; userIds: string[] }>>();
    for (const r of reactionRows) {
      let groups = reactionMap.get(r.messageId);
      if (!groups) {
        groups = [];
        reactionMap.set(r.messageId, groups);
      }
      let group = groups.find((x) => x.emoji === r.emoji);
      if (!group) {
        group = { emoji: r.emoji, userIds: [] };
        groups.push(group);
      }
      group.userIds.push(r.userId);
    }
    const pinned = new Set(pinnedIds);

    const formattedQuoted = quotedMessages.map((q) => this.messageMapper.formatReplyPreviewRow(q));
    const [[filteredRoot, ...filteredReplies], filteredQuoted] = await Promise.all([
      this.messageMapper.filterMessagesForViewer(orgId, userId, [
        this.messageMapper.formatMessageRow(
          root,
          replies.length,
          reactionMap.get(root.id) || [],
          pinned.has(root.id),
        ),
        ...replies.map((r) =>
          this.messageMapper.formatMessageRow(r, 0, reactionMap.get(r.id) || [], pinned.has(r.id)),
        ),
      ]),
      formattedQuoted.length > 0
        ? this.messageMapper.filterMessagesForViewer(orgId, userId, formattedQuoted)
        : Promise.resolve([]),
    ]);

    const loadedIds = new Set<string>([root.id, ...replies.map((r) => r.id)]);
    const hasExternalReplyRef = [root, ...replies].some(
      (m) => Boolean(m.replyToId && !loadedIds.has(m.replyToId)),
    );
    const payload = {
      root: filteredRoot!,
      replies: filteredReplies,
      ...(hasExternalReplyRef ? { quotedMessages: filteredQuoted } : {}),
    };

    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs > 500) {
      console.warn(
        `[Api][SlowThread] channel=${channelId} root=${rootMessageId} replies=${replies.length} elapsed=${elapsedMs.toFixed(0)}ms`,
      );
    }

    return payload;
  }

  async markThreadRead(channelId: string, rootMessageId: string, userId: string) {
    const now = new Date();
    await this.messageRepo.markThreadRead(channelId, rootMessageId, userId, now);
    return { ok: true, channelId, rootMessageId, userId, lastReadAt: now.getTime() };
  }
}
