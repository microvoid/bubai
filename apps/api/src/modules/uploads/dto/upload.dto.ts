import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UploadAttachmentResponseSchema = z.object({
  attachment: z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number(),
    url: z.string(),
  }),
});

export class UploadAttachmentResponseDto extends createZodDto(UploadAttachmentResponseSchema) {}
