import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { ActivityReadService } from './activity-read.service.js';
import { ActivityController } from './activity.controller.js';
import { ActivityService } from './activity.service.js';
import { BootstrapController } from './bootstrap.controller.js';
import { BootstrapService } from './bootstrap.service.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';
import { UnreadService } from './unread.service.js';

@Module({
  imports: [ChannelsModule, MessagesModule],
  controllers: [BootstrapController, SearchController, ActivityController],
  providers: [
    ActivityReadService,
    ActivityService,
    SearchService,
    UnreadService,
    BootstrapService,
  ],
  exports: [BootstrapService, ActivityReadService],
})
export class BootstrapModule {}
