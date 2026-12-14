import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { isAllowedAttachmentUrlShape } from '../../../common/security/attachment-url.policy.js';

const botImAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  url: z.string().refine((url) => isAllowedAttachmentUrlShape(url), {
    message: 'Invalid attachment URL',
  }),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationMs: z.number().int().positive().optional(),
});

const BotImSendSchema = z.object({
  botId: z.string().trim().min(1).max(128).optional(),
  bindingId: z.string().trim().min(1).max(128).optional(),
  externalChatId: z.string().trim().min(1).max(256).optional(),
  chatName: z.string().trim().min(1).max(256).optional(),
  chat: z.string().trim().min(1).max(256).optional(),
  platform: z.string().trim().min(1).max(64).optional(),
  installationId: z.string().trim().min(1).max(128).optional(),
  content: z.string().max(100_000).optional(),
  attachments: z.array(botImAttachmentSchema).max(20).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export class BotImSendDto extends createZodDto(BotImSendSchema) {}
