import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UpdateProfileStatusSchema = z.object({
  text: z.string(),
  emoji: z.string(),
  expiresAt: z.number().int(),
});

export const ProfileStatusResponseSchema = z.object({
  status: z
    .object({
      text: z.string(),
      emoji: z.string(),
      expiresAt: z.number(),
    })
    .nullable(),
});

export class UpdateProfileStatusDto extends createZodDto(UpdateProfileStatusSchema) {}
export class ProfileStatusResponseDto extends createZodDto(ProfileStatusResponseSchema) {}
