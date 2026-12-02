import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { BotAuthResult } from '../../auth/auth.service.js';
import { BotAuthGuard } from '../../auth/guards/bot-auth.guard.js';
import { BotAuth } from '../../common/decorators/bot-auth.decorator.js';
import { BotRoute } from '../../common/decorators/bot-route.decorator.js';
import {
  BotCompleteTurnDto,
  BotCreateAskDto,
  BotHeartbeatDto,
  BotPatchMessageDto,
  BotPermissionAskDto,
  BotPostMessageDto,
  BotProgressDto,
  BotReactionDto,
  BotRegisterAgentsDto,
} from './dto/bot-api.dto.js';
import { BotControlService } from './services/bot-control.service.js';
import { BotMessagesService } from './services/bot-messages.service.js';
import { BotTurnUpdatesService } from './services/bot-turn-updates.service.js';
import { ReplyPolicyService } from '../agents/services/reply-policy.service.js';

@ApiTags('Bot API')
@ApiBearerAuth('botBearerAuth')
@BotRoute()
@UseGuards(BotAuthGuard)
@Controller('api/bot')
export class BotApiController {
  constructor(
    private readonly botMessages: BotMessagesService,
    private readonly botTurnUpdates: BotTurnUpdatesService,
    private readonly botControl: BotControlService,
    private readonly replyPolicyService: ReplyPolicyService,
  ) {}

  @Post('messages')
  @ApiOperation({ operationId: 'bot_messages_post', summary: 'Post an outbound bot message or settle a placeholder' })
  @ApiOkResponse({ description: 'Created or settled bot message' })
  async postMessage(
    @BotAuth() botAuth: BotAuthResult,
    @Body() body: BotPostMessageDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.botMessages.postMessage(botAuth, body);
    res.status(result.status);
    return result.body;
  }

  @Post('messages/:messageId/progress')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'bot_messages_progress', summary: 'Push live tool progress for a running turn' })
  @ApiOkResponse({ description: 'Progress update result' })
  pushProgress(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Body() body: BotProgressDto,
  ) {
    return this.botTurnUpdates.pushProgress(botAuth, messageId, body);
  }

  @Post('messages/:messageId/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'bot_messages_complete', summary: 'Settle a running bot turn with terminal status' })
  @ApiOkResponse({ description: 'Turn completion result' })
  completeTurn(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Body() body: BotCompleteTurnDto,
  ) {
    return this.botTurnUpdates.completeTurn(botAuth, messageId, body);
  }

  @Patch('messages/:messageId')
  @ApiOperation({ operationId: 'bot_messages_patch', summary: 'Update a bot message or turn card' })
  @ApiOkResponse({ description: 'Updated bot message' })
  patchMessage(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Body() body: BotPatchMessageDto,
  ) {
    return this.botTurnUpdates.patchMessage(botAuth, messageId, body);
  }

  @Post('messages/:messageId/reactions')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'bot_messages_react', summary: 'Add, remove, or toggle a bot reaction on a message' })
  @ApiOkResponse({ description: 'Updated reactions' })
  reactToMessage(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Body() body: BotReactionDto,
  ) {
    return this.botMessages.reactToMessage(botAuth, messageId, body);
  }

  @Post('agents/register')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'bot_agents_register', summary: 'Register or sync external agents' })
  @ApiOkResponse({ description: 'Registered agent IDs' })
  registerAgents(@BotAuth() botAuth: BotAuthResult, @Body() body: BotRegisterAgentsDto) {
    return this.botControl.registerAgents(botAuth, body);
  }

  @Get('agents/:agentId/reply-policies')
  @ApiOperation({ operationId: 'bot_agents_reply_policies_get', summary: 'Read an agent reply policies across channels' })
  @ApiOkResponse({ description: 'Agent reply policies' })
  getBotReplyPolicies(
    @BotAuth() botAuth: BotAuthResult,
    @Param('agentId') agentId: string,
  ) {
    if (botAuth.botUserId && botAuth.botUserId !== agentId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    return this.replyPolicyService.getReplyPolicies(agentId, null);
  }

  @Patch('agents/:agentId/channels/:channelRef/reply-policy')
  @ApiOperation({ operationId: 'bot_agents_channel_reply_policy_update', summary: 'Update channel reply policy on behalf of the bot owner who triggered actingTurnId' })
  @ApiOkResponse({ description: 'Updated channel reply policy or confirmation prompt' })
  updateBotChannelReplyPolicy(
    @BotAuth() botAuth: BotAuthResult,
    @Param('agentId') agentId: string,
    @Param('channelRef') channelRef: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.replyPolicyService.updateChannelReplyPolicyFromBotTurn(botAuth, agentId, channelRef, body);
  }

  @Post('heartbeat')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'bot_heartbeat', summary: 'Report HTTP heartbeat and presence for an agent' })
  @ApiOkResponse({ description: 'Heartbeat confirmation' })
  heartbeat(@BotAuth() botAuth: BotAuthResult, @Body() body: BotHeartbeatDto) {
    return this.botControl.recordHeartbeat(botAuth, body);
  }

  @Get('channels/:channelId/messages')
  @ApiOperation({ operationId: 'bot_channel_messages', summary: 'Fetch recent channel or thread history for a bot' })
  @ApiOkResponse({ description: 'Channel or thread messages' })
  getChannelMessages(
    @BotAuth() botAuth: BotAuthResult,
    @Param('channelId') channelId: string,
    @Query('botId') botId?: string,
    @Query('threadId') threadId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.botMessages.getChannelMessages(botAuth, channelId, { botId, threadId, limit });
  }

  @Post('messages/:messageId/permission-asks')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'bot_permission_asks_create', summary: 'Create a local tool permission approval ask' })
  @ApiOkResponse({ description: 'Created permission ask' })
  createPermissionAsk(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Body() body: BotPermissionAskDto,
  ) {
    return this.botControl.createPermissionAsk(botAuth, messageId, body);
  }

  @Post('asks')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'bot_asks_create', summary: 'Create a native interactive ask prompt' })
  @ApiOkResponse({ description: 'Created ask' })
  createAsk(@BotAuth() botAuth: BotAuthResult, @Body() body: BotCreateAskDto) {
    return this.botControl.createAsk(botAuth, body);
  }
}
