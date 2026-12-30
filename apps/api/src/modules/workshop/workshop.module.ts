import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { BootstrapModule } from '../bootstrap/bootstrap.module.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { UploadsModule } from '../uploads/uploads.module.js';
import { BridgeBotAvailabilityPolicy } from './bridge-bot-availability.policy.js';
import { BridgeChatPolicy } from './bridge-chat-policy.policy.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuDocCommentPlaceholderService } from './feishu-doc-comment-placeholder.service.js';
import { FeishuDocCommentService } from './feishu-doc-comment.service.js';
import { FeishuMediaService } from './feishu-media.service.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import { FeishuWsManagerService } from './feishu-ws-manager.service.js';
import { ImBridgeAdapterRegistry } from './im-bridge-adapter-registry.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { ImBridgeProactiveService } from './im-bridge-proactive.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from './workshop-agent-sync.service.js';
import { WorkshopBridgeBindingsService } from './workshop-bridge-bindings.service.js';
import { WorkshopBridgeThreadService } from './workshop-bridge-thread.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopLogRetentionService } from './workshop-log-retention.service.js';
import { WorkshopSiteService } from './workshop-site.service.js';
import { WorkshopStaticServeService } from './workshop-static-serve.service.js';
import { WorkshopTurnUsageOverviewService } from './workshop-turn-usage-overview.service.js';
import { WorkshopTurnUsageService } from './workshop-turn-usage.service.js';
import { WorkshopController } from './workshop.controller.js';
import { WorkshopService } from './workshop.service.js';

@Module({
  imports: [ChannelsModule, AgentsModule, MessagesModule, BootstrapModule, UploadsModule],
  controllers: [WorkshopController],
  providers: [
    SecretVaultService,
    SafeOutboundHttpService,
    WebhookDispatcherService,
    WorkshopCatalogService,
    BridgeBotAvailabilityPolicy,
    BridgeChatPolicy,
    WorkshopBridgeThreadService,
    WorkshopBridgeService,
    WorkshopLogRetentionService,
    WorkshopAgentSyncService,
    FeishuMediaService,
    FeishuReactionsService,
    FeishuContextService,
    FeishuDocCommentPlaceholderService,
    FeishuDocCommentService,
    FeishuBridgeAdapter,
    ImBridgeAdapterRegistry,
    ImBridgeProactiveService,
    ImBridgeDispatcherService,
    WorkshopBridgeBindingsService,
    FeishuWsManagerService,
    WorkshopSiteService,
    WorkshopStaticServeService,
    WorkshopTurnUsageOverviewService,
    WorkshopTurnUsageService,
    WorkshopService,
  ],
  exports: [
    SecretVaultService,
    SafeOutboundHttpService,
    WebhookDispatcherService,
    WorkshopCatalogService,
    BridgeBotAvailabilityPolicy,
    BridgeChatPolicy,
    WorkshopBridgeThreadService,
    WorkshopBridgeService,
    WorkshopLogRetentionService,
    WorkshopAgentSyncService,
    FeishuMediaService,
    FeishuReactionsService,
    FeishuContextService,
    FeishuDocCommentPlaceholderService,
    FeishuDocCommentService,
    FeishuBridgeAdapter,
    ImBridgeAdapterRegistry,
    ImBridgeProactiveService,
    ImBridgeDispatcherService,
    WorkshopBridgeBindingsService,
    FeishuWsManagerService,
    WorkshopSiteService,
    WorkshopStaticServeService,
    WorkshopTurnUsageOverviewService,
    WorkshopTurnUsageService,
    WorkshopService,
  ],
})
export class WorkshopModule {}
