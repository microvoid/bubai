import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const SetReminderSchema = z.object({
  channelId: z.string(),
  dueAt: z.number().int(),
});

export const ReminderItemSchema = z.object({
  messageId: z.string(),
  channelId: z.string(),
  threadId: z.string().nullable(),
  preview: z.string(),
  dueAt: z.number(),
});

export const ReminderListResponseSchema = z.object({
  reminders: z.array(ReminderItemSchema),
});

export class SetReminderDto extends createZodDto(SetReminderSchema) {}
export class ReminderListResponseDto extends createZodDto(ReminderListResponseSchema) {}
