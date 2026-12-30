import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthModule } from './auth/auth.module.js';
import { GlobalHttpExceptionFilter } from './common/filters/http-exception.filter.js';
import { DbMetricsInterceptor } from './common/interceptors/db-metrics.interceptor.js';
import { NoStoreCacheInterceptor } from './common/interceptors/no-store-cache.interceptor.js';
import { AppZodValidationPipe } from './common/pipes/zod-validation.pipe.js';
import { AppConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { LoggingModule } from './logging/logging.module.js';
import { RequestContextMiddleware } from './logging/request-context.middleware.js';
import { AgentsModule } from './modules/agents/agents.module.js';
import { BootstrapModule } from './modules/bootstrap/bootstrap.module.js';
import { BotApiModule } from './modules/bot-api/bot-api.module.js';
import { ChannelsModule } from './modules/channels/channels.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { InviteLinksModule } from './modules/invite-links/invite-links.module.js';
import { MessagesModule } from './modules/messages/messages.module.js';
import { ProfileModule } from './modules/profile/profile.module.js';
import { PushModule } from './modules/push/push.module.js';
import { QuotasModule } from './modules/quotas/quotas.module.js';
import { RemindersModule } from './modules/reminders/reminders.module.js';
import { SessionsModule } from './modules/sessions/sessions.module.js';
import { SidebarGroupsModule } from './modules/sidebar-groups/sidebar-groups.module.js';
import { SitesModule } from './modules/sites/sites.module.js';
import { StaticServeModule } from './modules/static-serve/static-serve.module.js';
import { UploadsModule } from './modules/uploads/uploads.module.js';
import { WaitlistModule } from './modules/waitlist/waitlist.module.js';
import { WorkshopModule } from './modules/workshop/workshop.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { StorageModule } from './storage/storage.module.js';

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    AppConfigModule,
    LoggingModule,
    DatabaseModule,
    QuotasModule,
    AuthModule,
    StorageModule,
    RealtimeModule,
    HealthModule,
    InviteLinksModule,
    ChannelsModule,
    MessagesModule,
    BootstrapModule,
    AgentsModule,
    BotApiModule,
    SessionsModule,
    ProfileModule,
    RemindersModule,
    PushModule,
    SidebarGroupsModule,
    UploadsModule,
    WaitlistModule,
    WorkshopModule,
    SitesModule,
    StaticServeModule,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: GlobalHttpExceptionFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: DbMetricsInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: NoStoreCacheInterceptor,
    },
    {
      provide: APP_PIPE,
      useClass: AppZodValidationPipe,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(RequestContextMiddleware)
      .forRoutes({ path: '/{*splat}', method: RequestMethod.ALL });
  }
}
