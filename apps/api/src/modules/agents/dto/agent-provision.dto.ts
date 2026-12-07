import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const ProvisionAgentSchema = z.object({
  agentId: z.string().optional(),
  name: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  avatarUrl: z.string().optional(),
  adapterType: z.enum(['gateway', 'webhook', 'botmux']).optional(),
  externalId: z.string().optional(),
  cliId: z.string().optional(),
  workingDir: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  webhookUrl: z.string().nullable().optional(),
  webhookSecret: z.string().optional(),
  channelId: z.string().optional(),
  channelName: z.string().optional(),
  organizationId: z.string().optional(),
  community: z.string().optional(),
  autoReply: z.boolean().optional(),
  issueKey: z.boolean().optional(),
  keyScope: z.enum(['bot', 'bot-server']).optional(),
  issueApiKey: z.boolean().optional(),
  reuseExisting: z.boolean().optional(),
  userId: z.string().optional(),
});

export class ProvisionAgentDto extends createZodDto(ProvisionAgentSchema) {}
