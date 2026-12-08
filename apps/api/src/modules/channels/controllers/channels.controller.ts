import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { ResolvedChannel } from '../../../common/decorators/resolved-channel.decorator.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import {
  ArchiveChannelDto,
  ChannelDeleteResponseDto,
  ChannelResponseDto,
  CreateChannelDto,
  UpdateChannelSettingsDto,
} from '../dto/channel.dto.js';
import { ChannelAccessGuard } from '../guards/channel-access.guard.js';
import { ChannelsService } from '../services/channels.service.js';

@ApiTags('Channels')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/channels')
export class ChannelsController {
  constructor(private readonly service: ChannelsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'channels_create', summary: 'Create a channel' })
  @ApiCreatedResponse({ type: ChannelResponseDto })
  create(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Body() body: CreateChannelDto,
  ) {
    const userId = authedUserId || body.userId?.trim() || 'u-owner';
    return this.service.createChannel(userId, orgId, body);
  }

  @Patch(':channelId/settings')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'channels_update_settings', summary: 'Update channel settings' })
  @ApiOkResponse({ type: ChannelResponseDto })
  updateSettings(
    @Param('channelId') channelId: string,
    @ResolvedChannel() channel: ChannelRow | null,
    @Body() body: UpdateChannelSettingsDto,
  ) {
    return this.service.updateSettings(channelId, channel, body);
  }

  @Patch(':channelId/archive')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'channels_archive', summary: 'Archive or unarchive a channel' })
  @ApiOkResponse({ type: ChannelResponseDto })
  archive(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @ResolvedChannel() channel: ChannelRow | null,
    @Body() body: ArchiveChannelDto,
  ) {
    const userId = authedUserId || body.userId?.trim() || 'u-owner';
    return this.service.archiveChannel(channelId, userId, channel, body);
  }

  @Delete(':channelId')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'channels_delete', summary: 'Delete a channel' })
  @ApiOkResponse({ type: ChannelDeleteResponseDto })
  remove(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Query('userId') queryUserId: string | undefined,
    @ResolvedChannel() channel: ChannelRow | null,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.deleteChannel(channelId, userId, channel);
  }
}
