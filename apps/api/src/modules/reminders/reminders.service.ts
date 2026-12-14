import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import type { SetReminderDto } from './dto/reminder.dto.js';

@Injectable()
export class RemindersService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async listReminders(userId: string, organizationId: string | null) {
    const rows = await this.prisma.$queryRaw<
      Array<{
        messageId: string;
        channelId: string;
        threadId: string | null;
        content: string;
        dueAt: Date;
      }>
    >(Prisma.sql`
      SELECT
        m.id AS "messageId",
        m.channel_id AS "channelId",
        m.thread_id AS "threadId",
        m.content,
        mr.due_at AS "dueAt"
      FROM message_reminders mr
      INNER JOIN messages m ON m.id = mr.message_id
      INNER JOIN channels c ON c.id = m.channel_id
      LEFT JOIN channel_reads cr ON cr.channel_id = c.id AND cr.user_id = ${userId}
      WHERE mr.user_id = ${userId}
        AND ${this.visibleTargetSql(userId, organizationId)}
      ORDER BY mr.due_at ASC, m.id ASC
    `);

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
    const targets = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT m.id
      FROM messages m
      INNER JOIN channels c ON c.id = m.channel_id
      LEFT JOIN channel_reads cr ON cr.channel_id = c.id AND cr.user_id = ${userId}
      WHERE m.id = ${messageId}::uuid
        AND c.id = ${body.channelId}::uuid
        AND ${this.visibleTargetSql(userId, organizationId)}
      LIMIT 1
    `);
    if (targets.length === 0) {
      throw new NotFoundException('Message unavailable');
    }
    const dueAt = new Date(body.dueAt);
    await this.prisma.messageReminder.upsert({
      where: { userId_messageId: { userId, messageId } },
      create: { userId, messageId, dueAt },
      update: { dueAt },
    });
    return { ok: true };
  }

  async deleteReminder(userId: string, organizationId: string | null, messageId: string) {
    if (!UUID_REGEX.test(messageId)) {
      throw new BadRequestException('Invalid message ID');
    }
    if (organizationId) {
      await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM message_reminders mr
        WHERE mr.user_id = ${userId}
          AND mr.message_id = ${messageId}::uuid
          AND EXISTS (
            SELECT 1 FROM messages m
            JOIN channels c ON c.id = m.channel_id
            WHERE m.id = mr.message_id AND c.organization_id = ${organizationId}
          )
      `);
    } else {
      await this.prisma.messageReminder.deleteMany({
        where: { userId, messageId },
      });
    }
    return { ok: true };
  }

  private visibleTargetSql(userId: string, organizationId: string | null): Prisma.Sql {
    return Prisma.sql`(
      c.kind <> 'bridge'
      AND ((c.visibility = 'public' AND c.kind <> 'dm')
        OR c.created_by_user_id = ${userId}
        OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ${userId}))
      ${organizationId ? Prisma.sql`AND c.organization_id = ${organizationId}` : Prisma.empty}
      AND m.deleted_at IS NULL
      AND NOT COALESCE(cr.hidden, false)
    )`;
  }
}
