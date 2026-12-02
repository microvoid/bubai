import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, channelReads, eq, sidebarGroups, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';

@Injectable()
export class SidebarGroupsService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  async create(userId: string, rawName?: string) {
    const name = (rawName || '').trim().slice(0, 60);
    if (!name) throw new BadRequestException('Group name required');
    const [created] = await this.db
      .insert(sidebarGroups)
      .values({ userId, name })
      .returning();
    return { group: { id: created.id, name: created.name } };
  }

  async rename(userId: string, groupId: string, rawName?: string) {
    const name = (rawName || '').trim().slice(0, 60);
    if (!name) throw new BadRequestException('Group name required');
    const [updated] = await this.db
      .update(sidebarGroups)
      .set({ name })
      .where(and(eq(sidebarGroups.id, groupId), eq(sidebarGroups.userId, userId)))
      .returning();
    if (!updated) throw new NotFoundException('Group not found');
    return { group: { id: updated.id, name: updated.name } };
  }

  async remove(userId: string, groupId: string) {
    await this.db
      .update(channelReads)
      .set({ groupId: null })
      .where(and(eq(channelReads.userId, userId), eq(channelReads.groupId, groupId)));
    await this.db
      .delete(sidebarGroups)
      .where(and(eq(sidebarGroups.id, groupId), eq(sidebarGroups.userId, userId)));
    return { ok: true, id: groupId };
  }
}
