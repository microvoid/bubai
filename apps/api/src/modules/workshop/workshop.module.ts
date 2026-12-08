import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuWsManagerService } from './feishu-ws-manager.service.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopAgentSyncService } from './workshop-agent-sync.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopController } from './workshop.controller.js';
import { WorkshopService } from './workshop.service.js';

@Module({
  imports: [AgentsModule, MessagesModule],
  controllers: [WorkshopController],
  providers: [
    SecretVaultService,
    SafeOutboundHttpService,
    WebhookDispatcherService,
    WorkshopCatalogService,
    WorkshopBridgeService,
    WorkshopAgentSyncService,
    FeishuBridgeAdapter,
    ImBridgeDispatcherService,
    FeishuWsManagerService,
    WorkshopService,
  ],
  exports: [
    SecretVaultService,
    SafeOutboundHttpService,
    WebhookDispatcherService,
    WorkshopCatalogService,
    WorkshopBridgeService,
    WorkshopAgentSyncService,
    FeishuBridgeAdapter,
    ImBridgeDispatcherService,
    FeishuWsManagerService,
    WorkshopService,
  ],
})
export class WorkshopModule {}
