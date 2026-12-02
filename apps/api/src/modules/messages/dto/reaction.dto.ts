import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ToggleReactionSchema = z.object({
  userId: z.string().optional(),
  emoji: z.string().optional(),
});

export class ToggleReactionDto extends createZodDto(ToggleReactionSchema) {}
