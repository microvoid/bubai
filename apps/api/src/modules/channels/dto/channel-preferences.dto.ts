import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ChannelPinSettingSchema = z.object({
  userId: z.string().optional(),
  pinned: z.boolean(),
});

export const ChannelReadVisibleSchema = z.object({
  userId: z.string().optional(),
  messages: z.array(z.object({ id: z.string(), activityAt: z.number() })).optional(),
});

export const ChannelReadSchema = z.object({
  userId: z.string().optional(),
  includeThreads: z.boolean().optional(),
});

export const ChannelUserOnlySchema = z.object({
  userId: z.string().optional(),
});

export const ChannelMuteSchema = z.object({
  userId: z.string().optional(),
  muted: z.boolean().optional(),
});

export const ChannelHideSchema = z.object({
  userId: z.string().optional(),
  hidden: z.boolean().optional(),
});

export const ChannelPlacementSchema = z.object({
  userId: z.string().optional(),
  starred: z.boolean().optional(),
  groupId: z.string().nullable().optional(),
});

export class ChannelPinSettingDto extends createZodDto(ChannelPinSettingSchema) {}
export class ChannelReadVisibleDto extends createZodDto(ChannelReadVisibleSchema) {}
export class ChannelReadDto extends createZodDto(ChannelReadSchema) {}
export class ChannelUserOnlyDto extends createZodDto(ChannelUserOnlySchema) {}
export class ChannelMuteDto extends createZodDto(ChannelMuteSchema) {}
export class ChannelHideDto extends createZodDto(ChannelHideSchema) {}
export class ChannelPlacementDto extends createZodDto(ChannelPlacementSchema) {}
