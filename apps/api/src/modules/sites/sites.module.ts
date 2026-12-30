import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module.js';
import { SiteAccessGuard } from './site-access.guard.js';
import { SiteDataApiService } from './site-data-api.service.js';
import { SiteDoSqliteService } from './site-do-sqlite.service.js';
import { SiteGatewayService } from './site-gateway.service.js';
import { SiteManagementService } from './site-management.service.js';
import { SiteOriginServerService } from './site-origin-server.service.js';
import { SitePublishService } from './site-publish.service.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';
import { SiteTicketPolicy } from './site-ticket.policy.js';
import { SiteController } from './site.controller.js';

@Module({
  imports: [AuthModule],
  controllers: [SiteController],
  providers: [
    SiteTicketPolicy,
    SiteDoSqliteService,
    SiteSqliteService,
    SiteSqliteQueryService,
    SiteAccessGuard,
    SiteManagementService,
    SitePublishService,
    SiteDataApiService,
    SiteGatewayService,
    SiteOriginServerService,
  ],
  exports: [
    SiteOriginServerService,
    SiteManagementService,
    SiteDoSqliteService,
    SiteSqliteService,
    SiteSqliteQueryService,
  ],
})
export class SitesModule {}
