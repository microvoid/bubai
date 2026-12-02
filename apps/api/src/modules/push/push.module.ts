import { Module } from '@nestjs/common';
import { PushController } from './push.controller.js';
import { PushNotificationListener } from './push-notification.listener.js';
import { PushNotificationService } from './push-notification.service.js';

@Module({
  controllers: [PushController],
  providers: [PushNotificationService, PushNotificationListener],
  exports: [PushNotificationService],
})
export class PushModule {}
