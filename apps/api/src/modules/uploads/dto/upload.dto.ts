import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UploadAttachmentResponseSchema = z.object({
  attachment: z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number(),
    url: z.string(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    durationMs: z.number().int().positive().optional(),
  }),
});

export class UploadAttachmentResponseDto extends createZodDto(UploadAttachmentResponseSchema) {}
