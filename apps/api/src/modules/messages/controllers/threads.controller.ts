import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { ChannelAccessGuard } from '../../channels/guards/channel-access.guard.js';
import { ThreadReadDto } from '../dto/thread.dto.js';
import { ThreadsService } from '../services/threads.service.js';

@ApiTags('Threads')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard, ChannelAccessGuard)
@Controller('api/channels/:channelId/threads/:rootMessageId')
export class ThreadsController {
  constructor(private readonly service: ThreadsService) {}

  @Get('preview')
  @ApiOperation({ operationId: 'threads_preview', summary: 'Get thread reply preview & unread count' })
  @ApiOkResponse({ description: 'Thread reply preview' })
  getPreview(
    @Param('channelId') channelId: string,
    @Param('rootMessageId') rootMessageId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.getThreadPreview(channelId, rootMessageId, userId, orgId);
  }

  @Get()
  @ApiOperation({ operationId: 'threads_detail', summary: 'Get thread root and all replies' })
  @ApiOkResponse({ description: 'Thread root and replies' })
  getDetail(
    @Param('channelId') channelId: string,
    @Param('rootMessageId') rootMessageId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.getThreadDetail(channelId, rootMessageId, userId, orgId);
  }

  @Post('read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'threads_mark_read', summary: 'Mark a thread as read' })
  @ApiOkResponse({ description: 'Updated thread lastReadAt' })
  markRead(
    @Param('channelId') channelId: string,
    @Param('rootMessageId') rootMessageId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body?: ThreadReadDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.service.markThreadRead(channelId, rootMessageId, userId);
  }
}
