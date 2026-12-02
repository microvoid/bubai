import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { MessageCreatedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { PushNotificationService } from './push-notification.service.js';

@Injectable()
export class PushNotificationListener {
  constructor(private readonly pushService: PushNotificationService) {}

  @OnEvent(EventNames.MessageCreated)
  onMessageCreated(event: MessageCreatedEvent): void {
    if (event.options?.notifyMobile === false) return;
    void this.pushService
      .notifyMobileMembers(event.channel, event.message)
      .catch((error) => console.warn('Mobile push delivery failed', String(error)));
  }
}
