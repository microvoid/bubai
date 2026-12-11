import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UpdateAgentProfileSchema = z.object({
  displayName: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  systemPrompt: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
  archived: z.boolean().optional(),
  webhookUrl: z.string().nullable().optional(),
});

export class UpdateAgentProfileDto extends createZodDto(UpdateAgentProfileSchema) {}

export const UpdateAgentRuntimeSchema = z
  .object({
    model: z.string().max(200).nullable().optional(),
    reasoningEffort: z.string().max(64).nullable().optional(),
    serviceTier: z.string().max(64).nullable().optional(),
    workspaceMode: z.enum(['local', 'worktree', 'worktree-auto']).nullable().optional(),
    worktreeBase: z.string().max(128).nullable().optional(),
    responseStyle: z.enum(['concise', 'balanced', 'detailed']).nullable().optional(),
    delegateVisibility: z.enum(['progress-only', 'thread']).nullable().optional(),
  })
  .strict();

export class UpdateAgentRuntimeDto extends createZodDto(UpdateAgentRuntimeSchema) {}
