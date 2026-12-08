import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { ResolvedChannel } from '../../../common/decorators/resolved-channel.decorator.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { ChannelPinsResponseDto, PinMessageDto } from '../dto/channel-pins.dto.js';
import { ChannelAccessGuard } from '../guards/channel-access.guard.js';
import { ChannelPinsService } from '../services/channel-pins.service.js';

@ApiTags('Channels')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard, ChannelAccessGuard)
@Controller('api/channels/:channelId/pins')
export class ChannelPinsController {
  constructor(private readonly service: ChannelPinsService) {}

  @Get()
  @ApiOperation({ operationId: 'channels_pins_list', summary: 'List pinned messages in channel' })
  @ApiOkResponse({ type: ChannelPinsResponseDto })
  async list(@Param('channelId') channelId: string) {
    return { pins: await this.service.listPins(channelId) };
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_pins_add', summary: 'Pin a message in channel' })
  @ApiOkResponse({ type: ChannelPinsResponseDto })
  pin(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @ResolvedChannel() preloaded: ChannelRow | null,
    @Body() body: PinMessageDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.service.pinMessage(channelId, body?.messageId, userId, preloaded);
  }

  @Delete(':messageId')
  @ApiOperation({ operationId: 'channels_pins_remove', summary: 'Unpin a message in channel' })
  @ApiOkResponse({ type: ChannelPinsResponseDto })
  unpin(
    @Param('channelId') channelId: string,
    @Param('messageId') messageId: string,
    @ResolvedChannel() preloaded: ChannelRow | null,
  ) {
    return this.service.unpinMessage(channelId, messageId, preloaded);
  }
}
