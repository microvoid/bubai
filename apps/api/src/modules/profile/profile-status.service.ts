import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { authSchema } from '@bubai/auth';
import { and, eq, gt, profileStatuses, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { PresenceChangedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import type { UpdateProfileStatusDto } from './dto/profile-status.dto.js';

@Injectable()
export class ProfileStatusService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly events: EventEmitter2,
  ) {}

  async getStatus(userId: string | null) {
    const owner = this.requireOwner(userId);
    const [row] = await this.db
      .select()
      .from(profileStatuses)
      .where(and(eq(profileStatuses.userId, owner), gt(profileStatuses.expiresAt, new Date())));
    return {
      status: row ? { text: row.text, emoji: row.emoji, expiresAt: row.expiresAt.getTime() } : null,
    };
  }

  async putStatus(userId: string | null, body: UpdateProfileStatusDto) {
    const owner = this.requireOwner(userId);
    if (typeof body?.text !== 'string' || typeof body?.emoji !== 'string') {
      throw new BadRequestException('Enter a status or emoji');
    }
    const text = body.text.trim();
    const emoji = body.emoji.trim();
    if ((!text && !emoji) || Array.from(text).length > 280 || Array.from(emoji).length > 64) {
      throw new BadRequestException('Invalid profile status');
    }
    if (
      !Number.isSafeInteger(body.expiresAt) ||
      body.expiresAt <= Date.now() ||
      !Number.isFinite(new Date(body.expiresAt).getTime())
    ) {
      throw new BadRequestException('Choose a future expiration time');
    }
    const expiresAt = new Date(body.expiresAt);
    await this.db
      .insert(profileStatuses)
      .values({ userId: owner, text, emoji, expiresAt })
      .onConflictDoUpdate({ target: profileStatuses.userId, set: { text, emoji, expiresAt } });
    await this.notifyPresenceChange(owner);
    return { status: { text, emoji, expiresAt: expiresAt.getTime() } };
  }

  async deleteStatus(userId: string | null) {
    const owner = this.requireOwner(userId);
    await this.db.delete(profileStatuses).where(eq(profileStatuses.userId, owner));
    await this.notifyPresenceChange(owner);
    return { status: null };
  }

  private requireOwner(userId: string | null): string {
    if (!userId) {
      throw new UnauthorizedException('Sign in to edit your profile status');
    }
    return userId;
  }

  private async notifyPresenceChange(userId: string): Promise<void> {
    const orgs = await this.db
      .select({ organizationId: authSchema.member.organizationId })
      .from(authSchema.member)
      .where(eq(authSchema.member.userId, userId));
    for (const org of orgs) {
      await this.events.emitAsync(
        EventNames.PresenceChanged,
        new PresenceChangedEvent(org.organizationId),
      );
    }
    if (orgs.length === 0) {
      await this.events.emitAsync(EventNames.PresenceChanged, new PresenceChangedEvent(null));
    }
  }
}
