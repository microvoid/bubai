import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const attachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  url: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationMs: z.number().int().positive().optional(),
});

const BotPostMessageSchema = z.object({
  standalone: z.boolean().optional(),
  botId: z.string().optional(),
  channelId: z.string().optional(),
  channelName: z.string().optional(),
  content: z.string().optional(),
  threadId: z.string().nullable().optional(),
  replyToId: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
  attachments: z.array(attachmentSchema).optional(),
  botmuxSessionId: z.string().optional(),
  adapterMeta: z.record(z.unknown()).optional(),
});

export class BotPostMessageDto extends createZodDto(BotPostMessageSchema) {}

const BotProgressSchema = z.record(z.unknown());
export class BotProgressDto extends createZodDto(BotProgressSchema) {}

const BotCompleteTurnSchema = z.object({
  content: z.string(),
  status: z.enum(['completed', 'failed', 'interrupted', 'timeout']),
  adapterMeta: z.record(z.unknown()).optional(),
  attachments: z.array(attachmentSchema).max(16).optional(),
});

export class BotCompleteTurnDto extends createZodDto(BotCompleteTurnSchema) {}

const BotPatchMessageSchema = z.object({
  content: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'interrupted', 'timeout', 'dispatch_failed']).optional(),
  summary: z.string().optional(),
  progress: z.unknown().optional(),
  adapterMeta: z.record(z.unknown()).optional(),
  attachments: z.array(attachmentSchema).optional(),
});

export class BotPatchMessageDto extends createZodDto(BotPatchMessageSchema) {}

const BotReactionSchema = z.object({
  botId: z.string().optional(),
  emoji: z.string().optional(),
  action: z.enum(['toggle', 'add', 'remove']).optional(),
});

export class BotReactionDto extends createZodDto(BotReactionSchema) {}

const BotRegisterAgentsSchema = z.record(z.unknown());
export class BotRegisterAgentsDto extends createZodDto(BotRegisterAgentsSchema) {}

const BotHeartbeatSchema = z.object({
  agentId: z.string().optional(),
  status: z.enum(['online', 'offline']).optional(),
  capabilities: z.array(z.string()).optional(),
  ttlMs: z.number().optional(),
});

export class BotHeartbeatDto extends createZodDto(BotHeartbeatSchema) {}

const BotPermissionAskSchema = z.object({
  askId: z.string().optional(),
  question: z.string().optional(),
  expiresAt: z.number().optional(),
});

export class BotPermissionAskDto extends createZodDto(BotPermissionAskSchema) {}

const BotCreateAskSchema = z.object({
  askId: z.string().optional(),
  expiresAt: z.number().optional(),
  agentId: z.string().optional(),
  botName: z.string().optional(),
  sessionId: z.string().optional(),
  title: z.string().optional(),
  prompt: z.string().optional(),
  questions: z
    .array(
      z.object({
        question: z.string().optional(),
        header: z.string().optional(),
        multiSelect: z.boolean().optional(),
        options: z
          .array(
            z.object({
              key: z.string(),
              label: z.string(),
              description: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

export class BotCreateAskDto extends createZodDto(BotCreateAskSchema) {}
