import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ThreadReadSchema = z.object({
  userId: z.string().optional(),
});

export class ThreadReadDto extends createZodDto(ThreadReadSchema) {}
