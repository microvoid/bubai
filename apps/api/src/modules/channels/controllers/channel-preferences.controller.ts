import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { ResolvedChannel } from '../../../common/decorators/resolved-channel.decorator.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import {
  ChannelHideDto,
  ChannelMuteDto,
  ChannelPinSettingDto,
  ChannelPlacementDto,
  ChannelReadDto,
  ChannelReadVisibleDto,
  ChannelUserOnlyDto,
} from '../dto/channel-preferences.dto.js';
import { ChannelAccessGuard } from '../guards/channel-access.guard.js';
import { ChannelPreferencesService } from '../services/channel-preferences.service.js';

@ApiTags('Channels')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard, ChannelAccessGuard)
@Controller('api/channels/:channelId')
export class ChannelPreferencesController {
  constructor(private readonly service: ChannelPreferencesService) {}

  @Put('pin')
  @ApiOperation({ operationId: 'channels_pin_toggle', summary: 'Pin or unpin channel in sidebar' })
  @ApiOkResponse({ description: 'Updated pin state' })
  setPinned(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body: ChannelPinSettingDto,
  ) {
    const userId = authedUserId || body.userId?.trim() || 'u-owner';
    return this.service.setPinned(channelId, userId, body.pinned);
  }

  @Post('read-visible')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_read_visible', summary: 'Acknowledge visible root messages' })
  @ApiOkResponse({ description: 'Acknowledged IDs and updated unread counts' })
  readVisible(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @ResolvedChannel() preloaded: ChannelRow | null,
    @Body() body: ChannelReadVisibleDto,
  ) {
    const userId = authUserId || body?.userId?.trim() || 'u-owner';
    return this.service.readVisible({
      channelId,
      userId,
      authUserId,
      bodyUserId: body?.userId,
      orgId,
      preloaded,
      batch: body?.messages,
    });
  }

  @Post('read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_mark_read', summary: 'Mark channel as read' })
  @ApiOkResponse({ description: 'Updated lastReadAt' })
  markRead(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body?: ChannelReadDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.service.markRead(channelId, userId, Boolean(body?.includeThreads));
  }

  @Post('unread')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_mark_unread', summary: 'Mark channel as unread' })
  @ApiOkResponse({ description: 'Marked unread' })
  markUnread(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body?: ChannelUserOnlyDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.service.markUnread(channelId, userId);
  }

  @Post('mute')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_mute', summary: 'Mute or unmute a channel' })
  @ApiOkResponse({ description: 'Updated mute setting' })
  setMute(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body: ChannelMuteDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.service.setMute(channelId, userId, Boolean(body?.muted));
  }

  @Post('hide')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_hide', summary: 'Hide or unhide a channel' })
  @ApiOkResponse({ description: 'Updated hidden setting' })
  setHidden(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body: ChannelHideDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    const hidden = body?.hidden !== undefined ? Boolean(body.hidden) : true;
    return this.service.setHidden(channelId, userId, hidden);
  }

  @Post('placement')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'channels_placement', summary: 'Update channel star/group placement' })
  @ApiOkResponse({ description: 'Updated placement' })
  setPlacement(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body: ChannelPlacementDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.service.setPlacement(channelId, userId, body ?? {});
  }
}
