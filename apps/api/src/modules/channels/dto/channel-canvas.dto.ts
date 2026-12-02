import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UpdateChannelCanvasSchema = z.object({
  userId: z.string().optional(),
  revision: z.number(),
  content: z.string(),
});

export const ChannelCanvasResponseSchema = z.object({
  content: z.string(),
  revision: z.number(),
  editable: z.boolean(),
});

export class UpdateChannelCanvasDto extends createZodDto(UpdateChannelCanvasSchema) {}
export class ChannelCanvasResponseDto extends createZodDto(ChannelCanvasResponseSchema) {}
