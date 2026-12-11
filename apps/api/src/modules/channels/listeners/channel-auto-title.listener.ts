import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { MessageCreatedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelAutoTitleService } from '../services/channel-auto-title.service.js';

@Injectable()
export class ChannelAutoTitleListener {
  private readonly logger = new Logger(ChannelAutoTitleListener.name);

  constructor(private readonly autoTitleService: ChannelAutoTitleService) {}

  @OnEvent(EventNames.MessageCreated, { async: true })
  async handleMessageCreated(event: MessageCreatedEvent): Promise<void> {
    try {
      await this.autoTitleService.handleMessageCreated(event);
    } catch (err) {
      this.logger.warn(
        `Unhandled error in channel auto-title listener (${event.channel?.id ?? 'unknown'}): ${String(err)}`,
      );
    }
  }
}
