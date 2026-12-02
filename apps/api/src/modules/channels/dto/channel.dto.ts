import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const CreateChannelSchema = z.object({
  name: z.string().optional(),
  topic: z.string().optional(),
  userId: z.string().optional(),
  visibility: z.string().optional(),
  ttlSeconds: z.number().optional(),
});

export const UpdateChannelSettingsSchema = z.object({
  userId: z.string().optional(),
  name: z.string().optional(),
  topic: z.string().optional(),
  replyMode: z.string().optional(),
});

export const ArchiveChannelSchema = z.object({
  userId: z.string().optional(),
  archived: z.boolean().optional(),
});

export const ChannelResponseSchema = z.object({
  channel: z.record(z.unknown()),
});

export const ChannelDeleteResponseSchema = z.object({
  ok: z.boolean(),
  id: z.string(),
});

export class CreateChannelDto extends createZodDto(CreateChannelSchema) {}
export class UpdateChannelSettingsDto extends createZodDto(UpdateChannelSettingsSchema) {}
export class ArchiveChannelDto extends createZodDto(ArchiveChannelSchema) {}
export class ChannelResponseDto extends createZodDto(ChannelResponseSchema) {}
export class ChannelDeleteResponseDto extends createZodDto(ChannelDeleteResponseSchema) {}
