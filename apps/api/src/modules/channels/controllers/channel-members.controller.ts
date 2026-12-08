import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser, type AuthenticatedRequest } from '../../../common/decorators/current-user.decorator.js';
import { ResolvedChannel } from '../../../common/decorators/resolved-channel.decorator.js';
import { OkResponseDto } from '../../../common/dto/ok-response.dto.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import {
  AddChannelMemberDto,
  AddDmMembersDto,
  OpenDmDto,
  RemoveChannelMemberDto,
} from '../dto/channel-members.dto.js';
import { ChannelAccessGuard } from '../guards/channel-access.guard.js';
import { ChannelMembersService } from '../services/channel-members.service.js';

@ApiTags('Channels')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api')
export class ChannelMembersController {
  constructor(private readonly service: ChannelMembersService) {}

  @Post('dms')
  @ApiOperation({ operationId: 'dms_open', summary: 'Open or create a direct conversation' })
  @ApiOkResponse({ description: 'Direct conversation channel' })
  async openDm(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Body() body: OpenDmDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const actor = authedUserId || body?.userId?.trim() || 'u-owner';
    const result = await this.service.openDm(actor, orgId, body);
    res.status(result.status);
    return result.body;
  }

  @Post('channels/:channelId/dm-members')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'dms_add_members', summary: 'Add participants to a direct conversation' })
  @ApiOkResponse({ description: 'Updated DM or history choice prompt' })
  addDmMembers(
    @Param('channelId') channelId: string,
    @CurrentUser() actor: string,
    @CurrentOrg() orgId: string | null,
    @Body() body: AddDmMembersDto,
  ) {
    return this.service.addDmMembers(channelId, actor, orgId, body);
  }

  @Get('channels/:channelId/members')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'channels_members_list', summary: 'List channel members' })
  @ApiOkResponse({ description: 'Channel member roster' })
  listMembers(
    @Param('channelId') channelId: string,
    @ResolvedChannel() channel: ChannelRow | null,
  ) {
    return this.service.listMembers(channelId, channel);
  }

  @Post('channels/:channelId/members')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'channels_members_add', summary: 'Add or update a channel member' })
  @ApiOkResponse({ description: 'Added or updated channel member' })
  addMember(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @ResolvedChannel() channel: ChannelRow | null,
    @Body() body: AddChannelMemberDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const actor = authedUserId || body?.userId?.trim() || 'u-owner';
    const workspaceAccessVerified =
      req.bubai?.workspaceAccessVerified?.userId === actor &&
      req.bubai?.workspaceAccessVerified?.orgId === orgId;
    return this.service.addMember(
      channelId,
      actor,
      orgId,
      channel,
      body,
      workspaceAccessVerified,
    );
  }

  @Delete('channels/:channelId/members')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'channels_members_remove', summary: 'Remove a channel member' })
  @ApiOkResponse({ type: OkResponseDto })
  removeMember(
    @Param('channelId') channelId: string,
    @ResolvedChannel() channel: ChannelRow | null,
    @Body() body: RemoveChannelMemberDto,
  ) {
    return this.service.removeMember(channelId, channel, body);
  }
}
