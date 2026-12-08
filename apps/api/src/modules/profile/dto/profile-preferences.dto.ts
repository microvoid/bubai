import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const UpdateProfilePreferencesSchema = z.object({
  locale: z.string().nullable(),
});

export const ProfilePreferencesResponseSchema = z.object({
  locale: z.string().nullable(),
});

export class UpdateProfilePreferencesDto extends createZodDto(UpdateProfilePreferencesSchema) {}
export class ProfilePreferencesResponseDto extends createZodDto(ProfilePreferencesResponseSchema) {}
