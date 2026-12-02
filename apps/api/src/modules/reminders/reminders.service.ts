import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and,
  asc,
  channelReads,
  channels,
  eq,
  isNull,
  messageReminders,
  messages,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import type { SetReminderDto } from './dto/reminder.dto.js';

@Injectable()
export class RemindersService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly channelAccess: ChannelAccessPolicy,
  ) {}

  async listReminders(userId: string, organizationId: string | null) {
    const rows = await this.db
      .select({
        messageId: messages.id,
        channelId: messages.channelId,
        threadId: messages.threadId,
        content: messages.content,
        dueAt: messageReminders.dueAt,
      })
      .from(messageReminders)
      .innerJoin(messages, eq(messages.id, messageReminders.messageId))
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .leftJoin(
        channelReads,
        and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)),
      )
      .where(and(eq(messageReminders.userId, userId), this.visibleTarget(userId, organizationId)))
      .orderBy(asc(messageReminders.dueAt), asc(messages.id));

    return {
      reminders: rows.map(({ content, dueAt, ...target }) => ({
        ...target,
        preview: Array.from(content.trim()).slice(0, 100).join(''),
        dueAt: dueAt.getTime(),
      })),
    };
  }

  async setReminder(
    userId: string,
    organizationId: string | null,
    messageId: string,
    body: SetReminderDto,
  ) {
    if (
      !UUID_REGEX.test(messageId) ||
      typeof body?.channelId !== 'string' ||
      !UUID_REGEX.test(body.channelId) ||
      !Number.isSafeInteger(body.dueAt) ||
      body.dueAt <= Date.now() ||
      !Number.isFinite(new Date(body.dueAt).getTime())
    ) {
      throw new BadRequestException('Choose a message and a future time');
    }
    const [target] = await this.db
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .leftJoin(
        channelReads,
        and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)),
      )
      .where(
        and(
          eq(messages.id, messageId),
          eq(channels.id, body.channelId),
          this.visibleTarget(userId, organizationId),
        ),
      );
    if (!target) {
      throw new NotFoundException('Message unavailable');
    }
    const dueAt = new Date(body.dueAt);
    await this.db
      .insert(messageReminders)
      .values({ userId, messageId, dueAt })
      .onConflictDoUpdate({
        target: [messageReminders.userId, messageReminders.messageId],
        set: { dueAt },
      });
    return { ok: true };
  }

  async deleteReminder(userId: string, organizationId: string | null, messageId: string) {
    if (!UUID_REGEX.test(messageId)) {
      throw new BadRequestException('Invalid message ID');
    }
    await this.db
      .delete(messageReminders)
      .where(
        and(
          eq(messageReminders.userId, userId),
          eq(messageReminders.messageId, messageId),
          organizationId
            ? sql`EXISTS (SELECT 1 FROM ${messages} JOIN ${channels} ON ${channels.id} = ${messages.channelId}
                WHERE ${messages.id} = ${messageReminders.messageId} AND ${channels.organizationId} = ${organizationId})`
            : undefined,
        ),
      );
    return { ok: true };
  }

  private visibleTarget(userId: string, organizationId: string | null) {
    return and(
      this.channelAccess.channelAccessCondition(userId),
      organizationId ? eq(channels.organizationId, organizationId) : undefined,
      isNull(messages.deletedAt),
      sql`NOT COALESCE(${channelReads.hidden}, false)`,
    );
  }
}
