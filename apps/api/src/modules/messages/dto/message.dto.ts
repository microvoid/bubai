import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ListMessagesQuerySchema = z.object({
  userId: z.string().optional(),
  directoryPreview: z.string().optional(),
  before: z.string().optional(),
  beforeId: z.string().optional(),
  limit: z.string().optional(),
});

export const EditMessageSchema = z.object({
  content: z.string().optional(),
});

export const ActivityReadMarkSchema = z.object({
  grouped: z.boolean().optional(),
  unread: z.boolean().optional(),
  activityAt: z.number().optional(),
});

export class ListMessagesQueryDto extends createZodDto(ListMessagesQuerySchema) {}
export class EditMessageDto extends createZodDto(EditMessageSchema) {}
export class ActivityReadMarkDto extends createZodDto(ActivityReadMarkSchema) {}
