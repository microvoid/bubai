import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const OkResponseSchema = z.object({
  ok: z.boolean(),
});

export class OkResponseDto extends createZodDto(OkResponseSchema) {}
