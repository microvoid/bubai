import { Global, MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AccountEmailService } from './account-email.service.js';
import { AuthService } from './auth.service.js';
import { BetterAuthMiddleware } from './better-auth.middleware.js';
import { BotAuthGuard } from './guards/bot-auth.guard.js';
import { SessionAuthGuard } from './guards/session-auth.guard.js';
import { WorkspaceAccessGuard } from './guards/workspace-access.guard.js';
import { WorkspaceAccessPolicy } from './workspace-access.policy.js';

@Global()
@Module({
  providers: [
    AccountEmailService,
    AuthService,
    WorkspaceAccessPolicy,
    BetterAuthMiddleware,
    BotAuthGuard,
    WorkspaceAccessGuard,
    {
      provide: APP_GUARD,
      useClass: SessionAuthGuard,
    },
  ],
  exports: [
    AccountEmailService,
    AuthService,
    WorkspaceAccessPolicy,
    BotAuthGuard,
    WorkspaceAccessGuard,
  ],
})
export class AuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(BetterAuthMiddleware)
      .forRoutes({ path: 'api/auth/*splat', method: RequestMethod.ALL });
  }
}
