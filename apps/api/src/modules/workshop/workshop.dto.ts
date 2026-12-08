import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const ImportPluginSchema = z.object({
  manifest: z.record(z.unknown()),
  sourceUrl: z.string().url().optional(),
});

export class ImportWorkshopPluginDto extends createZodDto(ImportPluginSchema) {}

const CreateInstallationSchema = z.object({
  pluginId: z.string().min(2).max(64),
  name: z.string().min(1).max(120).optional(),
  config: z.record(z.unknown()).default({}),
  secrets: z.record(z.string()).optional(),
  botId: z.string().min(1).max(128).optional(),
  endpointUrl: z.string().url().optional(),
  transportMode: z.enum(['webhook', 'gateway_ws', 'cli', 'feishu_ws']).optional(),
});

export class CreateWorkshopInstallationDto extends createZodDto(CreateInstallationSchema) {}

const UpdateInstallationSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.unknown()).optional(),
  secrets: z.record(z.string()).optional(),
  endpointUrl: z.string().url().nullable().optional(),
  transportMode: z.enum(['webhook', 'gateway_ws', 'cli', 'feishu_ws']).optional(),
});

export class UpdateWorkshopInstallationDto extends createZodDto(UpdateInstallationSchema) {}

const BridgeInboundMessageSchema = z.object({
  installationId: z.string().uuid(),
  provider: z.enum(['feishu', 'slack', 'telegram', 'discord', 'custom']),
  externalChatId: z.string().min(1).max(256),
  externalChatName: z.string().min(1).max(120).optional(),
  externalMessageId: z.string().min(1).max(256),
  externalThreadId: z.string().min(1).max(256).optional(),
  externalRootId: z.string().min(1).max(256).optional(),
  externalParentId: z.string().min(1).max(256).optional(),
  senderExternalId: z.string().min(1).max(256).optional(),
  senderName: z.string().min(1).max(120).optional(),
  content: z.string().max(20_000),
  targetBotId: z.string().min(1).max(128).optional(),
  mentionedBot: z.boolean().optional(),
  chatType: z.enum(['dm', 'group']).optional(),
});

export class BridgeInboundMessageDto extends createZodDto(BridgeInboundMessageSchema) {}
