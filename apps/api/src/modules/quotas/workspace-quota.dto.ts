import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const WorkspaceQuotaOverridesSchema = z
  .object({
    maxMembers: z.number().int().positive().optional(),
    maxSchedules: z.number().int().positive().optional(),
    minScheduleIntervalSec: z.number().int().positive().optional(),
    maxStorageBytes: z.number().int().positive().optional(),
    maxUploadBytes: z.number().int().positive().optional(),
    maxFreeWorkspacesPerOwner: z.number().int().positive().optional(),
    maxLlmTokensPerHour: z.number().int().positive().optional(),
    maxLlmTokensPerMonth: z.number().int().positive().optional(),
    maxLlmOutputTokens: z.number().int().positive().optional(),
    maxLlmConcurrentStreams: z.number().int().positive().optional(),
  })
  .strict();

export const UpdateWorkspacePlanSchema = z.object({
  plan: z.enum(['free', 'pro', 'ultra']),
  status: z.enum(['active', 'expired', 'canceled']).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  overrides: WorkspaceQuotaOverridesSchema.nullable().optional(),
});

export class UpdateWorkspacePlanDto extends createZodDto(UpdateWorkspacePlanSchema) {}
