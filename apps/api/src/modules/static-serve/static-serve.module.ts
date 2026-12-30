import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { UploadsModule } from '../uploads/uploads.module.js';
import { WorkshopModule } from '../workshop/workshop.module.js';
import { StaticBundleArchiveService } from './static-bundle-archive.service.js';
import { StaticBundleService } from './static-bundle.service.js';
import { StaticGatewayController } from './static-gateway.controller.js';
import { StaticGatewayService } from './static-gateway.service.js';
import { StaticOriginServerService } from './static-origin-server.service.js';
import { StaticTextPreviewService } from './static-text-preview.service.js';
import { StaticTicketPolicy } from './static-ticket.policy.js';
import { StaticUpstreamService } from './static-upstream.service.js';

@Module({
  imports: [ChannelsModule, UploadsModule, AgentsModule, WorkshopModule],
  controllers: [StaticGatewayController],
  providers: [
    StaticTicketPolicy,
    StaticUpstreamService,
    StaticGatewayService,
    StaticBundleService,
    StaticBundleArchiveService,
    StaticTextPreviewService,
    StaticOriginServerService,
  ],
  exports: [
    StaticTicketPolicy,
    StaticGatewayService,
    StaticBundleService,
    StaticBundleArchiveService,
    StaticOriginServerService,
  ],
})
export class StaticServeModule {}
