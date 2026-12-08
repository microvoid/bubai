import { Body, Controller, Get, Param, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import {
  ChannelCanvasResponseDto,
  UpdateChannelCanvasDto,
} from '../dto/channel-canvas.dto.js';
import { ChannelAccessGuard } from '../guards/channel-access.guard.js';
import { ChannelCanvasService } from '../services/channel-canvas.service.js';

@ApiTags('Channels')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard, ChannelAccessGuard)
@Controller('api/channels/:channelId/canvas')
export class ChannelCanvasController {
  constructor(private readonly service: ChannelCanvasService) {}

  @Get()
  @ApiOperation({ operationId: 'channels_canvas_get', summary: 'Get channel canvas' })
  @ApiOkResponse({ type: ChannelCanvasResponseDto })
  getCanvas(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const viewer = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.getCanvas(channelId, viewer);
  }

  @Put()
  @ApiOperation({ operationId: 'channels_canvas_update', summary: 'Update channel canvas with optimistic revision check' })
  @ApiOkResponse({ type: ChannelCanvasResponseDto })
  updateCanvas(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @Body() body: UpdateChannelCanvasDto,
  ) {
    const viewer = authedUserId || body.userId?.trim() || 'u-owner';
    return this.service.updateCanvas(channelId, viewer, {
      content: body.content,
      revision: body.revision,
    });
  }
}
