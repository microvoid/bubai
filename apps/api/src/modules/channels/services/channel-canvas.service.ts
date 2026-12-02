import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  channelCanvases,
  channelMembers,
  channels,
  eq,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';

@Injectable()
export class ChannelCanvasService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  async getCanvas(channelId: string, viewer: string) {
    return this.executeCanvas(channelId, viewer);
  }

  async updateCanvas(
    channelId: string,
    viewer: string,
    change: { content: string; revision: number },
  ) {
    if (
      !Number.isSafeInteger(change.revision) ||
      change.revision < 0 ||
      typeof change.content !== 'string'
    ) {
      throw new BadRequestException('Invalid canvas revision or content');
    }
    return this.executeCanvas(channelId, viewer, change);
  }

  private async executeCanvas(
    channelId: string,
    viewer: string,
    change?: { content: string; revision: number },
  ) {
    return this.db.transaction(async (tx) => {
      const query = tx
        .select({
          id: channels.id,
          owner: channels.createdByUserId,
          archived: channels.archived,
        })
        .from(channels)
        .where(eq(channels.id, channelId));
      const [channel] = await (change ? query.for('update') : query);
      if (!channel) throw new NotFoundException('Channel not found');

      const [membership] = await tx
        .select({ id: channelMembers.id })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, viewer)));
      const editable = !channel.archived && (channel.owner === viewer || Boolean(membership));
      const [stored] = await tx
        .select()
        .from(channelCanvases)
        .where(eq(channelCanvases.channelId, channelId));
      const current = {
        content: stored?.content ?? '',
        revision: stored?.revision ?? 0,
        editable,
      };
      if (!change) return current;
      if (!editable) {
        throw new ForbiddenException('Only active channel members can edit the canvas');
      }
      if (change.content === current.content) return current;
      if (change.revision !== current.revision) {
        throw new ConflictException('画布已更新。请重新打开，核对最新内容后再保存。');
      }
      const next = { content: change.content, revision: current.revision + 1 };
      await tx
        .insert(channelCanvases)
        .values({ channelId, ...next })
        .onConflictDoUpdate({ target: channelCanvases.channelId, set: next });
      return { ...next, editable };
    });
  }
}
