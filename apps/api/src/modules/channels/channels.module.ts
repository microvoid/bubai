import { Module } from '@nestjs/common';
import {
  CHANNEL_READ_REPOSITORY,
  VISIBLE_READS_REPOSITORY,
} from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ChannelCanvasController } from './controllers/channel-canvas.controller.js';
import { ChannelMembersController } from './controllers/channel-members.controller.js';
import { ChannelPinsController } from './controllers/channel-pins.controller.js';
import { ChannelPreferencesController } from './controllers/channel-preferences.controller.js';
import { ChannelsController } from './controllers/channels.controller.js';
import { ChannelAccessGuard } from './guards/channel-access.guard.js';
import { ChannelMapper } from './mappers/channel.mapper.js';
import { ChannelAccessPolicy } from './policies/channel-access.policy.js';
import { DrizzleChannelReadRepository } from './repositories/drizzle-channel-read.repository.js';
import { DrizzleVisibleReadsRepository } from './repositories/drizzle-visible-reads.repository.js';
import { PrismaChannelReadRepository } from './repositories/prisma-channel-read.repository.js';
import { PrismaVisibleReadsRepository } from './repositories/prisma-visible-reads.repository.js';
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
    DrizzleVisibleReadsRepository,
    PrismaVisibleReadsRepository,
    {
      provide: VISIBLE_READS_REPOSITORY,
      inject: [AppConfigService, DrizzleVisibleReadsRepository, PrismaVisibleReadsRepository],
      useFactory: (
        config: AppConfigService,
        drizzleRepo: DrizzleVisibleReadsRepository,
        prismaRepo: PrismaVisibleReadsRepository,
      ) => (config.orm === 'prisma' ? prismaRepo : drizzleRepo),
    },
    DrizzleChannelReadRepository,
    PrismaChannelReadRepository,
    {
      provide: CHANNEL_READ_REPOSITORY,
      inject: [AppConfigService, DrizzleChannelReadRepository, PrismaChannelReadRepository],
      useFactory: (
        config: AppConfigService,
        drizzleRepo: DrizzleChannelReadRepository,
        prismaRepo: PrismaChannelReadRepository,
      ) => (config.orm === 'prisma' ? prismaRepo : drizzleRepo),
    },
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
    CHANNEL_READ_REPOSITORY,
    VisibleReadsService,
    ChannelsService,
    ChannelPinsService,
    ChannelMembersService,
  ],
})
export class ChannelsModule {}
