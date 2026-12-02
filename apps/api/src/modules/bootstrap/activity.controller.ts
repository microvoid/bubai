import { Body, Controller, Get, Param, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { OkResponseDto } from '../../common/dto/ok-response.dto.js';
import { ChannelAccessGuard } from '../channels/guards/channel-access.guard.js';
import { ActivityReadMarkDto } from '../messages/dto/message.dto.js';
import { ActivityService } from './activity.service.js';
import { UnreadService } from './unread.service.js';

@ApiTags('Bootstrap')
@ApiBearerAuth('bearerAuth')
@Controller('api')
export class ActivityController {
  constructor(
    private readonly activityService: ActivityService,
    private readonly unreadService: UnreadService,
  ) {}

  @Get('activity')
  @ApiOperation({ operationId: 'activity_list', summary: 'List mentions, DMs, and thread activity' })
  @ApiOkResponse({ description: 'Activity feed with total unread count' })
  listActivity(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
    @Query('includeRead') includeRead?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.activityService.listActivity(userId, orgId, includeRead === 'true');
  }

  @Put('channels/:channelId/activity-read/:messageId')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'activity_mark_read', summary: 'Mark an activity item as read or unread' })
  @ApiOkResponse({ type: OkResponseDto })
  markActivityRead(
    @Param('channelId') channelId: string,
    @Param('messageId') messageId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Body() body: ActivityReadMarkDto,
  ) {
    return this.activityService.updateActivityReadMark({
      channelId,
      messageId,
      userId,
      orgId,
      grouped: body?.grouped,
      unread: body?.unread,
      activityAt: body?.activityAt,
    });
  }

  @Get('unread')
  @ApiOperation({ operationId: 'unread_summary', summary: 'Get per-channel unread badge summaries' })
  @ApiOkResponse({ description: 'Channel unread summaries' })
  getUnread(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
    @Query('channelId') channelId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.unreadService.getUnread(userId, orgId, channelId);
  }
}
