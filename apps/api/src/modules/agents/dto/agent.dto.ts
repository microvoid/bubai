import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UpdateAgentProfileSchema = z.object({
  displayName: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  systemPrompt: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
  archived: z.boolean().optional(),
});

export class UpdateAgentProfileDto extends createZodDto(UpdateAgentProfileSchema) {}
