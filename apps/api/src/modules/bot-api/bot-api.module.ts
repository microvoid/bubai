import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { UploadsModule } from '../uploads/uploads.module.js';
import { WorkshopModule } from '../workshop/workshop.module.js';
import { BotApiController } from './bot-api.controller.js';
import { BotChannelContextController } from './bot-channel-context.controller.js';
import { BotDelegationController } from './bot-delegation.controller.js';
import { BotImController } from './bot-im.controller.js';
import { BotChannelContextService } from './services/bot-channel-context.service.js';
import { BotControlService } from './services/bot-control.service.js';
import { BotDelegationService } from './services/bot-delegation.service.js';
import { BotMessageReadService } from './services/bot-message-read.service.js';
import { BotMessagesService } from './services/bot-messages.service.js';
import { BotTurnFollowupService } from './services/bot-turn-followup.service.js';
import { BotTurnUpdatesService } from './services/bot-turn-updates.service.js';
import { BotTurnUsageService } from './services/bot-turn-usage.service.js';

@Module({
  imports: [AgentsModule, ChannelsModule, MessagesModule, UploadsModule, WorkshopModule],
  controllers: [BotApiController, BotChannelContextController, BotDelegationController, BotImController],
  providers: [
    BotChannelContextService,
    BotMessageReadService,
    BotMessagesService,
    BotTurnUpdatesService,
    BotTurnFollowupService,
    BotTurnUsageService,
    BotControlService,
    BotDelegationService,
  ],
})
export class BotApiModule {}
