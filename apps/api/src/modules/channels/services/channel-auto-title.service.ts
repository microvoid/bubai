import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import {
  ChannelUpdatedEvent,
  MessageCreatedEvent,
  type ChannelRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';
import { ChannelNamePolicy } from '../policies/channel-name.policy.js';
import { ChannelTitleSummarizerPolicy } from '../policies/channel-title-summarizer.policy.js';

@Injectable()
export class ChannelAutoTitleService {
  private readonly logger = new Logger(ChannelAutoTitleService.name);
  private readonly inFlightChannels = new Set<string>();
  private fetchImpl?: typeof fetch;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly channelMapper: ChannelMapper,
    private readonly events: EventEmitter2,
  ) {}

  setFetchImpl(fetchImpl?: typeof fetch): void {
    this.fetchImpl = fetchImpl;
  }

  async handleMessageCreated(
    event: MessageCreatedEvent,
    opts?: { fetchImpl?: typeof fetch },
  ): Promise<boolean> {
    if (!this.isEligibleEvent(event)) return false;

    const channelId = event.channel.id;
    const substantive = ChannelTitleSummarizerPolicy.extractSubstantiveMessageText(
      event.message.content,
      event.message.attachments,
    );
    if (!substantive) return false;

    if (this.inFlightChannels.has(channelId)) return false;
    this.inFlightChannels.add(channelId);

    try {
      const summary = await ChannelTitleSummarizerPolicy.summarizeChannelTitle(
        {
          content: event.message.content,
          attachments: event.message.attachments,
        },
        this.config.channelAutoTitleConfig,
        opts?.fetchImpl ?? this.fetchImpl,
      );
      if (!summary?.title) return false;

      const renamed = await this.applyAutoTitle(channelId, summary.title);
      if (!renamed) return false;

      const updated = (await this.prisma.channel.findUnique({
        where: { id: channelId },
      })) as ChannelRow | null;
      if (!updated) return false;

      const dto = this.channelMapper.toChannelInfo(updated);
      await this.events.emitAsync(
        EventNames.ChannelUpdated,
        new ChannelUpdatedEvent(updated, dto),
      );
      return true;
    } catch (err) {
      this.logger.warn(`Auto-title failed for channel ${channelId}: ${String(err)}`);
      return false;
    } finally {
      this.inFlightChannels.delete(channelId);
    }
  }

  private isEligibleEvent(event: MessageCreatedEvent): boolean {
    const channel = event.channel;
    const message = event.message;
    if (!channel || !message) return false;
    if (channel.kind !== 'channel') return false;
    if (channel.autoTitleStatus !== 'untitled') return false;
    if (channel.archived) return false;
    if (channel.expiresAt) {
      const expiresAtMs =
        channel.expiresAt instanceof Date
          ? channel.expiresAt.getTime()
          : new Date(channel.expiresAt).getTime();
      if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
        return false;
      }
    }
    if (!message.senderUserId || message.senderAgentId) return false;
    if (message.deletedAt) return false;
    return true;
  }

  private async applyAutoTitle(channelId: string, baseTitle: string): Promise<boolean> {
    const candidates: string[] = [baseTitle];
    for (let suffix = 2; suffix <= 9; suffix += 1) {
      candidates.push(`${baseTitle}-${suffix}`);
    }
    for (let i = 0; i < 3; i += 1) {
      candidates.push(`${baseTitle}-${randomBytes(2).toString('hex')}`);
    }

    for (const candidate of candidates) {
      try {
        const result = await this.prisma.channel.updateMany({
          where: { id: channelId, autoTitleStatus: 'untitled' },
          data: { name: candidate, autoTitleStatus: 'auto' },
        });
        if (result.count === 0) {
          return false;
        }
        return true;
      } catch (err) {
        if (ChannelNamePolicy.isUniqueConstraintError(err)) {
          continue;
        }
        throw err;
      }
    }

    return false;
  }
}
