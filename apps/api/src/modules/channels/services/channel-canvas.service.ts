import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';

@Injectable()
export class ChannelCanvasService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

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
    return this.prisma.$transaction(async (tx) => {
      const channelRows = await tx.$queryRaw<
        Array<{ id: string; owner: string | null; archived: boolean }>
      >(Prisma.sql`
        SELECT id, created_by_user_id AS "owner", archived
        FROM channels
        WHERE id = ${channelId}::uuid
        ${change ? Prisma.sql`FOR UPDATE` : Prisma.empty}
      `);
      const channel = channelRows[0];
      if (!channel) throw new NotFoundException('Channel not found');

      const membership = await tx.channelMember.findFirst({
        where: { channelId, userId: viewer },
        select: { id: true },
      });
      const editable = !channel.archived && (channel.owner === viewer || Boolean(membership));
      const stored = await tx.channelCanvas.findUnique({
        where: { channelId },
      });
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
      await tx.channelCanvas.upsert({
        where: { channelId },
        create: { channelId, ...next },
        update: next,
      });
      return { ...next, editable };
    });
  }
}
