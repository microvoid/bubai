import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const HealthzResponseSchema = z.object({
  ok: z.boolean(),
});

export const HealthResponseSchema = z.object({
  status: z.string(),
  botmux: z.object({
    connected: z.boolean(),
    authenticated: z.boolean(),
    detail: z.string().optional(),
  }),
  adapters: z.object({
    botmux: z.object({
      enabled: z.boolean(),
      connected: z.boolean(),
      authenticated: z.boolean(),
      detail: z.string().optional(),
    }),
    gateway: z.object({
      connectedAgents: z.number().int(),
    }),
  }),
});

export const InstanceQuerySchema = z.object({
  authOnly: z.string().optional(),
});

export const OfficialLlmInfoSchema = z.object({
  enabled: z.boolean(),
  provider: z.literal('bubai'),
  defaultModel: z.string(),
  displayName: z.string(),
  baseUrl: z.string(),
  vision: z.boolean(),
});

export const InstanceResponseSchema = z.object({
  name: z.string(),
  authRequired: z.boolean(),
  emailAndPasswordEnabled: z.boolean(),
  homeEnabled: z.boolean(),
  waitlistEnabled: z.boolean(),
  officialLlm: OfficialLlmInfoSchema,
  version: z.string().optional(),
  publicUrl: z.string().optional(),
  botmux: z
    .object({
      connected: z.boolean(),
      authenticated: z.boolean(),
      detail: z.string().optional(),
    })
    .optional(),
  capabilities: z
    .object({
      terminalProxy: z.boolean(),
      ws: z.boolean(),
      botGateway: z.boolean(),
      webhooks: z.boolean(),
    })
    .optional(),
});

export class HealthzResponseDto extends createZodDto(HealthzResponseSchema) {}
export class HealthResponseDto extends createZodDto(HealthResponseSchema) {}
export class InstanceQueryDto extends createZodDto(InstanceQuerySchema) {}
export class InstanceResponseDto extends createZodDto(InstanceResponseSchema) {}
