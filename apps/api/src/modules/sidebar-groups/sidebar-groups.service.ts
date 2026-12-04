import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';

@Injectable()
export class SidebarGroupsService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async create(userId: string, organizationId: string | null, rawName?: string) {
    const name = (rawName || '').trim().slice(0, 60);
    if (!name) throw new BadRequestException('Group name required');
    const created = await this.prisma.sidebarGroup.create({
      data: { userId, organizationId, name },
    });
    return { group: { id: created.id, name: created.name } };
  }

  async rename(
    userId: string,
    organizationId: string | null,
    groupId: string,
    rawName?: string,
  ) {
    const name = (rawName || '').trim().slice(0, 60);
    if (!name) throw new BadRequestException('Group name required');
    const existing = await this.prisma.sidebarGroup.findFirst({
      where: { id: groupId, userId, organizationId },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('Group not found');
    const updated = await this.prisma.sidebarGroup.update({
      where: { id: groupId },
      data: { name },
    });
    return { group: { id: updated.id, name: updated.name } };
  }

  async remove(userId: string, organizationId: string | null, groupId: string) {
    const deleted = await this.prisma.sidebarGroup.deleteMany({
      where: { id: groupId, userId, organizationId },
    });
    if (deleted.count > 0) {
      await this.prisma.channelRead.updateMany({
        where: { userId, groupId },
        data: { groupId: null },
      });
    }
    return { ok: true, id: groupId };
  }
}
