import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { ResolvedChannel } from '../../../common/decorators/resolved-channel.decorator.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { ChannelAccessGuard } from '../../channels/guards/channel-access.guard.js';
import { EditMessageDto, ListMessagesQueryDto } from '../dto/message.dto.js';
import { ToggleReactionDto } from '../dto/reaction.dto.js';
import { MessageReactionsService } from '../services/message-reactions.service.js';
import { MessagesService } from '../services/messages.service.js';

@ApiTags('Messages')
@ApiBearerAuth('bearerAuth')
@Controller('api')
export class MessagesController {
  constructor(
    private readonly messagesService: MessagesService,
    private readonly reactionsService: MessageReactionsService,
  ) {}

  @Get('channels/:channelId/messages')
  @UseGuards(ChannelAccessGuard)
  @ApiOperation({ operationId: 'messages_list', summary: 'List channel root messages with pagination' })
  @ApiOkResponse({ description: 'Paginated message list with reply previews' })
  listChannelMessages(
    @Param('channelId') channelId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @ResolvedChannel() preloaded: ChannelRow | null,
    @Query() query: ListMessagesQueryDto,
  ) {
    const userId = authedUserId || query.userId?.trim() || 'u-owner';
    return this.messagesService.listChannelMessages({
      channelId,
      userId,
      orgId,
      preloaded,
      query,
    });
  }

  @Get('messages/:messageId')
  @ApiOperation({ operationId: 'messages_get', summary: 'Get a single message by ID' })
  @ApiOkResponse({ description: 'Message detail' })
  getMessage(
    @Param('messageId') messageId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.messagesService.getMessage(messageId, userId, orgId);
  }

  @Patch('messages/:messageId')
  @ApiOperation({ operationId: 'messages_edit', summary: 'Edit a message' })
  @ApiOkResponse({ description: 'Updated message' })
  editMessage(
    @Param('messageId') messageId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Body() body: EditMessageDto,
  ) {
    return this.messagesService.editMessage(
      messageId,
      userId,
      orgId,
      body?.content,
      body?.mentions,
    );
  }

  @Delete('messages/:messageId')
  @ApiOperation({ operationId: 'messages_delete', summary: 'Soft-delete a message' })
  @ApiOkResponse({ description: 'Deleted message confirmation' })
  deleteMessage(
    @Param('messageId') messageId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    return this.messagesService.deleteMessage(messageId, userId, orgId);
  }

  @Post('messages/:messageId/reactions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'messages_toggle_reaction', summary: 'Toggle an emoji reaction on a message' })
  @ApiOkResponse({ description: 'Updated reactions list' })
  toggleReaction(
    @Param('messageId') messageId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Body() body: ToggleReactionDto,
  ) {
    const userId = authedUserId || body?.userId?.trim() || 'u-owner';
    return this.reactionsService.toggleReaction(messageId, userId, orgId, body?.emoji);
  }
}
