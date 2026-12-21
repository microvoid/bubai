import { Global, MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { RateLimitMiddleware } from '../common/middleware/rate-limit.middleware.js';
import { AttachmentUrlPolicy } from '../common/security/attachment-url.policy.js';
import { AccountEmailService } from './account-email.service.js';
import { AuthService } from './auth.service.js';
import { BetterAuthMiddleware } from './better-auth.middleware.js';
import { BotAuthGuard } from './guards/bot-auth.guard.js';
import { SessionAuthGuard } from './guards/session-auth.guard.js';
import { WorkspaceAccessGuard } from './guards/workspace-access.guard.js';
import { OfficialLlmAuthBridgeService } from './official-llm-auth-bridge.service.js';
import { WorkspaceAccessPolicy } from './workspace-access.policy.js';

@Global()
@Module({
  providers: [
    AccountEmailService,
    WorkspaceAccessPolicy,
    OfficialLlmAuthBridgeService,
    AuthService,
    AttachmentUrlPolicy,
    RateLimitMiddleware,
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
    OfficialLlmAuthBridgeService,
    AuthService,
    WorkspaceAccessPolicy,
    AttachmentUrlPolicy,
    RateLimitMiddleware,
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
