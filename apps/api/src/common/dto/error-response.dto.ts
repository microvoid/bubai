import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ErrorResponseSchema = z.object({
  error: z.string(),
});

export class ErrorResponseDto extends createZodDto(ErrorResponseSchema) {}
