import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { BotAuthResult } from '../../auth/auth.service.js';
import { BotAuthGuard } from '../../auth/guards/bot-auth.guard.js';
import { BotAuth } from '../../common/decorators/bot-auth.decorator.js';
import { BotRoute } from '../../common/decorators/bot-route.decorator.js';
import { BotChannelContextService } from './services/bot-channel-context.service.js';

@ApiTags('Bot API')
@ApiBearerAuth('botBearerAuth')
@BotRoute()
@UseGuards(BotAuthGuard)
@Controller('api/bot/channels')
export class BotChannelContextController {
  constructor(private readonly botChannelContext: BotChannelContextService) {}

  @Get(':channelId/search')
  @ApiOperation({
    operationId: 'bot_channel_search',
    summary: 'Search messages within a channel authorized for this bot',
  })
  @ApiOkResponse({ description: 'Matching channel messages' })
  searchChannelMessages(
    @BotAuth() botAuth: BotAuthResult,
    @Param('channelId') channelId: string,
    @Query('q') q?: string,
    @Query('botId') botId?: string,
    @Query('threadId') threadId?: string,
    @Query('sender') sender?: string,
    @Query('hasAttachments') hasAttachments?: string,
    @Query('limit') limit?: string,
  ) {
    return this.botChannelContext.searchChannelMessages(botAuth, channelId, {
      q,
      botId,
      threadId,
      sender,
      hasAttachments,
      limit,
    });
  }

  @Get(':channelId/threads')
  @ApiOperation({
    operationId: 'bot_channel_threads',
    summary: 'List active threads and deterministic branch summaries in a channel',
  })
  @ApiOkResponse({ description: 'Channel thread summaries' })
  listChannelThreads(
    @BotAuth() botAuth: BotAuthResult,
    @Param('channelId') channelId: string,
    @Query('botId') botId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.botChannelContext.listChannelThreads(botAuth, channelId, { botId, limit });
  }

  @Get(':channelId/pins')
  @ApiOperation({
    operationId: 'bot_channel_pins',
    summary: 'Fetch pinned messages in a channel authorized for this bot',
  })
  @ApiOkResponse({ description: 'Pinned channel messages' })
  getChannelPins(
    @BotAuth() botAuth: BotAuthResult,
    @Param('channelId') channelId: string,
    @Query('botId') botId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.botChannelContext.getChannelPins(botAuth, channelId, { botId, limit });
  }

  @Get(':channelId/canvas')
  @ApiOperation({
    operationId: 'bot_channel_canvas',
    summary: 'Fetch the shared channel canvas for a channel authorized for this bot',
  })
  @ApiOkResponse({ description: 'Shared channel canvas content and revision' })
  getChannelCanvas(
    @BotAuth() botAuth: BotAuthResult,
    @Param('channelId') channelId: string,
    @Query('botId') botId?: string,
  ) {
    return this.botChannelContext.getChannelCanvas(botAuth, channelId, { botId });
  }
}
