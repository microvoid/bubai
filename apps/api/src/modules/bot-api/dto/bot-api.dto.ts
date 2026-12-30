import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { isAllowedAttachmentUrlShape } from '../../../common/security/attachment-url.policy.js';

const attachmentStaticMetaSchema = z.object({
  installationId: z.string().max(128).optional(),
  bundleId: z.string().max(128).optional(),
  botId: z.string().max(128).optional(),
  mount: z.string().max(64).optional(),
  relPath: z.string().max(1024).optional(),
  entryFile: z.string().max(256).optional(),
  mode: z.enum(['gateway_tunnel', 'upstream_http', 'hosted_snapshot', 'upload']).optional(),
  expiresAt: z.string().max(64).optional(),
});

const attachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  url: z.string().refine((url) => isAllowedAttachmentUrlShape(url), {
    message: 'Invalid attachment URL',
  }),
  kind: z.enum(['file', 'bundle', 'live_mount']).optional(),
  downloadUrl: z
    .string()
    .refine((url) => isAllowedAttachmentUrlShape(url), {
      message: 'Invalid attachment downloadUrl',
    })
    .optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationMs: z.number().int().positive().optional(),
  previewUrl: z
    .string()
    .refine((url) => isAllowedAttachmentUrlShape(url), {
      message: 'Invalid attachment previewUrl',
    })
    .optional(),
  previewKind: z.enum(['static-file', 'static-site', 'inline-doc']).optional(),
  staticMeta: attachmentStaticMetaSchema.optional(),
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
  usage: z.record(z.unknown()).optional(),
});

export class BotCompleteTurnDto extends createZodDto(BotCompleteTurnSchema) {}

const BotCreateFollowupTurnSchema = z.object({
  botId: z.string().trim().max(128).optional(),
  channelId: z.string().uuid(),
  threadId: z.string().uuid().nullable().optional(),
  parentTurnId: z.string().uuid().optional(),
  triggerMessageIds: z.array(z.string().uuid()).min(1).max(32),
  absorbedTurnIds: z.array(z.string().uuid()).max(32).optional(),
});

export class BotCreateFollowupTurnDto extends createZodDto(BotCreateFollowupTurnSchema) {}

const BotPatchTurnUsageSchema = z.object({
  usage: z.record(z.unknown()),
});

export class BotPatchTurnUsageDto extends createZodDto(BotPatchTurnUsageSchema) {}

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

const botRuntimeConfigSchema = z
  .object({
    model: z.string().max(128).optional(),
    reasoningEffort: z.string().max(64).optional(),
    serviceTier: z.string().max(64).optional(),
    workspaceMode: z.enum(['local', 'worktree', 'worktree-auto']).optional(),
    worktreeBase: z.string().max(128).optional(),
    responseStyle: z.enum(['concise', 'balanced', 'detailed']).optional(),
    delegateVisibility: z.enum(['progress-only', 'thread']).optional(),
  })
  .strict();

export const BotRegisterAgentItemSchema = z
  .object({
    agentId: z.string().trim().min(1).max(128),
    organizationId: z.string().trim().min(1).max(128).nullable().optional(),
    ownerUserId: z.string().trim().min(1).max(128).nullable().optional(),
    adapterType: z.enum(['botmux', 'gateway', 'webhook']).optional(),
    externalId: z.string().trim().max(256).nullable().optional(),
    defaultName: z.string().trim().max(128).nullable().optional(),
    displayName: z.string().trim().max(128).nullable().optional(),
    description: z.string().max(280).nullable().optional(),
    systemPrompt: z.string().max(16_384).nullable().optional(),
    avatarUrl: z.string().max(2048).nullable().optional(),
    cliId: z.string().max(64).nullable().optional(),
    workingDir: z.string().max(1024).nullable().optional(),
    capabilities: z.array(z.string().max(64)).max(32).nullable().optional(),
    runtimeConfig: botRuntimeConfigSchema.nullable().optional(),
    webhookUrl: z.string().max(2048).nullable().optional(),
    webhookSecret: z.string().max(512).nullable().optional(),
    touchLastSeen: z.boolean().optional(),
  })
  .strict();

export const BotRegisterAgentsSchema = z
  .object({
    agents: z.array(BotRegisterAgentItemSchema).max(50).optional(),
    agent: BotRegisterAgentItemSchema.optional(),
    agentId: z.string().trim().min(1).max(128).optional(),
    organizationId: z.string().trim().min(1).max(128).nullable().optional(),
    ownerUserId: z.string().trim().min(1).max(128).nullable().optional(),
    adapterType: z.enum(['botmux', 'gateway', 'webhook']).optional(),
    externalId: z.string().trim().max(256).nullable().optional(),
    defaultName: z.string().trim().max(128).nullable().optional(),
    displayName: z.string().trim().max(128).nullable().optional(),
    description: z.string().max(280).nullable().optional(),
    systemPrompt: z.string().max(16_384).nullable().optional(),
    avatarUrl: z.string().max(2048).nullable().optional(),
    cliId: z.string().max(64).nullable().optional(),
    workingDir: z.string().max(1024).nullable().optional(),
    capabilities: z.array(z.string().max(64)).max(32).nullable().optional(),
    runtimeConfig: botRuntimeConfigSchema.nullable().optional(),
    webhookUrl: z.string().max(2048).nullable().optional(),
    webhookSecret: z.string().max(512).nullable().optional(),
    touchLastSeen: z.boolean().optional(),
  })
  .strict();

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
