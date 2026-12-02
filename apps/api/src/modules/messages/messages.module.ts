import { Module } from '@nestjs/common';
import { MESSAGE_REPOSITORY } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { MessagesController } from './controllers/messages.controller.js';
import { ThreadsController } from './controllers/threads.controller.js';
import { MessageMapper } from './mappers/message.mapper.js';
import { DrizzleMessageRepository } from './repositories/drizzle-message.repository.js';
import { PrismaMessageRepository } from './repositories/prisma-message.repository.js';
import { MessageReactionsService } from './services/message-reactions.service.js';
import { MessagesService } from './services/messages.service.js';
import { ThreadsService } from './services/threads.service.js';

@Module({
  imports: [ChannelsModule],
  controllers: [MessagesController, ThreadsController],
  providers: [
    DrizzleMessageRepository,
    PrismaMessageRepository,
    {
      provide: MESSAGE_REPOSITORY,
      inject: [AppConfigService, DrizzleMessageRepository, PrismaMessageRepository],
      useFactory: (
        config: AppConfigService,
        drizzleRepo: DrizzleMessageRepository,
        prismaRepo: PrismaMessageRepository,
      ) => (config.orm === 'prisma' ? prismaRepo : drizzleRepo),
    },
    MessageMapper,
    MessagesService,
    MessageReactionsService,
    ThreadsService,
  ],
  exports: [MessageMapper, MessagesService, MessageReactionsService, ThreadsService],
})
export class MessagesModule {}
