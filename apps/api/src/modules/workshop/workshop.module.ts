import { Module } from '@nestjs/common';
import { MessagesModule } from '../messages/messages.module.js';
import { FeishuWebhookService } from './feishu-webhook.service.js';
import { SafeOutboundHttpService } from './safe-http.service.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WebhookDispatcherService } from './webhook-dispatcher.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopCatalogService } from './workshop-catalog.service.js';
import { WorkshopController } from './workshop.controller.js';
import { WorkshopService } from './workshop.service.js';

@Module({
  imports: [MessagesModule],
  controllers: [WorkshopController],
  providers: [
    SecretVaultService,
    SafeOutboundHttpService,
    WebhookDispatcherService,
    WorkshopCatalogService,
    WorkshopBridgeService,
    FeishuWebhookService,
    WorkshopService,
  ],
  exports: [
    SecretVaultService,
    SafeOutboundHttpService,
    WebhookDispatcherService,
    WorkshopCatalogService,
    WorkshopBridgeService,
    FeishuWebhookService,
    WorkshopService,
  ],
})
export class WorkshopModule {}
