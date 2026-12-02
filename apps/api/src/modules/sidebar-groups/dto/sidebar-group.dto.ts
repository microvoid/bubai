import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const SidebarGroupMutationSchema = z.object({
  userId: z.string().optional(),
  name: z.string().optional(),
});

export const SidebarGroupResponseSchema = z.object({
  group: z.object({
    id: z.string(),
    name: z.string(),
  }),
});

export const SidebarGroupDeleteResponseSchema = z.object({
  ok: z.boolean(),
  id: z.string(),
});

export class SidebarGroupMutationDto extends createZodDto(SidebarGroupMutationSchema) {}
export class SidebarGroupResponseDto extends createZodDto(SidebarGroupResponseSchema) {}
export class SidebarGroupDeleteResponseDto extends createZodDto(SidebarGroupDeleteResponseSchema) {}
