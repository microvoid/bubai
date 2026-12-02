import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const PinMessageSchema = z.object({
  messageId: z.string().optional(),
  userId: z.string().optional(),
});

export const ChannelPinsResponseSchema = z.object({
  pins: z.array(z.record(z.unknown())),
});

export class PinMessageDto extends createZodDto(PinMessageSchema) {}
export class ChannelPinsResponseDto extends createZodDto(ChannelPinsResponseSchema) {}
