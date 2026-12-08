import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const RegisterPushDeviceSchema = z.object({
  token: z.string().optional(),
  platform: z.string().optional(),
  locale: z.string().nullable().optional(),
});

export const UnregisterPushDeviceSchema = z.object({
  token: z.string().optional(),
});

export class RegisterPushDeviceDto extends createZodDto(RegisterPushDeviceSchema) {}
export class UnregisterPushDeviceDto extends createZodDto(UnregisterPushDeviceSchema) {}
