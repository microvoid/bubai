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
  transportMode: z.enum(['webhook', 'gateway_ws', 'cli', 'feishu_ws', 'gateway_tunnel', 'upstream_http', 'workspace_plugin']).optional(),
});

export class CreateWorkshopInstallationDto extends createZodDto(CreateInstallationSchema) {}

const UpdateInstallationSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.unknown()).optional(),
  secrets: z.record(z.string()).optional(),
  endpointUrl: z.string().url().nullable().optional(),
  transportMode: z.enum(['webhook', 'gateway_ws', 'cli', 'feishu_ws', 'gateway_tunnel', 'upstream_http', 'workspace_plugin']).optional(),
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
  chatType: z.enum(['dm', 'group', 'topic_group']).optional(),
});

export class BridgeInboundMessageDto extends createZodDto(BridgeInboundMessageSchema) {}

const BridgeChatPolicyPatchSchema = z.object({
  triggerMode: z.enum(['mention', 'all', 'thread_no_mention', 'inherit']).nullable().optional(),
  replyMode: z.enum(['interactive_card', 'plain_text', 'inherit']).nullable().optional(),
  replyTarget: z.enum(['reply_quote', 'thread', 'chat', 'inherit']).nullable().optional(),
  threadIsolation: z.enum(['auto', 'channel', 'inherit']).nullable().optional(),
  reactionsEnabled: z.boolean().nullable().optional(),
  contextHistoryLimit: z.number().int().min(0).max(30).nullable().optional(),
  systemPromptAppend: z.string().max(2000).nullable().optional(),
});

const UpdateBridgeBindingSchema = z.object({
  enabled: z.boolean().optional(),
  botId: z.string().min(1).max(128).nullable().optional(),
  externalChatName: z.string().max(120).nullable().optional(),
  syncMode: z.enum(['isolated_bridge', 'target_channel']).optional(),
  targetChannelId: z.string().uuid().optional(),
  policy: BridgeChatPolicyPatchSchema.optional(),
});

export class UpdateBridgeBindingDto extends createZodDto(UpdateBridgeBindingSchema) {}
