import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { BootstrapModule } from '../bootstrap/bootstrap.module.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { AsksController } from './controllers/asks.controller.js';
import { SessionsController } from './controllers/sessions.controller.js';
import { TerminalProxyController } from './controllers/terminal-proxy.controller.js';
import { SessionAccessPolicy } from './policies/session-access.policy.js';
import { AsksService } from './services/asks.service.js';
import { RuntimeRegistryService } from './services/runtime-registry.service.js';
import { SessionsService } from './services/sessions.service.js';
import { TerminalProxyService } from './services/terminal-proxy.service.js';

@Module({
  imports: [AgentsModule, ChannelsModule, BootstrapModule],
  controllers: [SessionsController, AsksController, TerminalProxyController],
  providers: [
    SessionAccessPolicy,
    TerminalProxyService,
    SessionsService,
    AsksService,
    RuntimeRegistryService,
  ],
  exports: [SessionAccessPolicy, TerminalProxyService],
})
export class SessionsModule {}
