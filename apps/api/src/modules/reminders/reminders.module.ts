import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module.js';
import { RemindersController } from './reminders.controller.js';
import { RemindersService } from './reminders.service.js';

@Module({
  imports: [ChannelsModule],
  controllers: [RemindersController],
  providers: [RemindersService],
})
export class RemindersModule {}
