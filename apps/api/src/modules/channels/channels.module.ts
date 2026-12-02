import { Module } from '@nestjs/common';
import { ChannelCanvasController } from './controllers/channel-canvas.controller.js';
import { ChannelMembersController } from './controllers/channel-members.controller.js';
import { ChannelPinsController } from './controllers/channel-pins.controller.js';
import { ChannelPreferencesController } from './controllers/channel-preferences.controller.js';
import { ChannelsController } from './controllers/channels.controller.js';
import { ChannelAccessGuard } from './guards/channel-access.guard.js';
import { ChannelMapper } from './mappers/channel.mapper.js';
import { ChannelAccessPolicy } from './policies/channel-access.policy.js';
import { TemporaryChannelsScheduler } from './schedulers/temporary-channels.scheduler.js';
import { ChannelCanvasService } from './services/channel-canvas.service.js';
import { ChannelMembersService } from './services/channel-members.service.js';
import { ChannelPinsService } from './services/channel-pins.service.js';
import { ChannelPreferencesService } from './services/channel-preferences.service.js';
import { ChannelsService } from './services/channels.service.js';
import { GroupDmsService } from './services/group-dms.service.js';
import { VisibleReadsService } from './services/visible-reads.service.js';

@Module({
  controllers: [
    ChannelsController,
    ChannelPreferencesController,
    ChannelCanvasController,
    ChannelPinsController,
    ChannelMembersController,
  ],
  providers: [
    ChannelAccessPolicy,
    ChannelAccessGuard,
    ChannelMapper,
    VisibleReadsService,
    ChannelCanvasService,
    GroupDmsService,
    ChannelsService,
    ChannelPreferencesService,
    ChannelPinsService,
    ChannelMembersService,
    TemporaryChannelsScheduler,
  ],
  exports: [
    ChannelAccessPolicy,
    ChannelAccessGuard,
    ChannelMapper,
    VisibleReadsService,
    ChannelsService,
    ChannelPinsService,
    ChannelMembersService,
  ],
})
export class ChannelsModule {}
