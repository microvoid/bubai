import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
  BotCreateFollowupTurnDto,
  BotHeartbeatDto,
  BotPatchMessageDto,
  BotPatchTurnUsageDto,
  BotPermissionAskDto,
  BotPostMessageDto,
  BotProgressDto,
  BotReactionDto,
  BotRegisterAgentsDto,
} from './dto/bot-api.dto.js';
import { BotControlService } from './services/bot-control.service.js';
import { BotMessagesService } from './services/bot-messages.service.js';
import { BotTurnFollowupService } from './services/bot-turn-followup.service.js';
import { BotTurnUpdatesService } from './services/bot-turn-updates.service.js';
import { BotTurnUsageService } from './services/bot-turn-usage.service.js';
import { ReplyPolicyService } from '../agents/services/reply-policy.service.js';
import { AgentSchedulesService } from '../agents/services/agent-schedules.service.js';

@ApiTags('Bot API')
@ApiBearerAuth('botBearerAuth')
@BotRoute()
@UseGuards(BotAuthGuard)
@Controller('api/bot')
export class BotApiController {
  constructor(
    private readonly botMessages: BotMessagesService,
    private readonly botTurnUpdates: BotTurnUpdatesService,
    private readonly botTurnFollowup: BotTurnFollowupService,
    private readonly botTurnUsage: BotTurnUsageService,
    private readonly botControl: BotControlService,
    private readonly replyPolicyService: ReplyPolicyService,
    private readonly agentSchedules: AgentSchedulesService,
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

  @Get('messages/:messageId/history')
  @ApiOperation({ operationId: 'bot_messages_history', summary: 'Fetch latest turn history snapshot for a queued turn' })
  @ApiOkResponse({ description: 'Latest turn history messages' })
  getTurnHistory(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
  ) {
    return this.botTurnUpdates.getTurnHistory(botAuth, messageId);
  }

  @Get('messages/:messageId')
  @ApiOperation({ operationId: 'bot_messages_get', summary: 'Fetch a single message visible to the bot' })
  @ApiOkResponse({ description: 'Message details with attachments' })
  getMessage(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Query('botId') botId?: string,
  ) {
    return this.botMessages.getMessage(botAuth, messageId, { botId });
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

  @Post('turns/followup')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'bot_turns_followup_create', summary: 'Start a fresh coalesced follow-up turn for absorbed thread messages' })
  @ApiOkResponse({ description: 'Created coalesced follow-up turn with latest history' })
  createFollowupTurn(
    @BotAuth() botAuth: BotAuthResult,
    @Body() body: BotCreateFollowupTurnDto,
  ) {
    return this.botTurnFollowup.createFollowupTurn(botAuth, body);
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

  @Patch('messages/:messageId/usage')
  @ApiOperation({ operationId: 'bot_messages_patch_usage', summary: 'Attach or update sanitized per-turn token usage on a settled bot message' })
  @ApiOkResponse({ description: 'Updated turn usage confirmation' })
  patchTurnUsage(
    @BotAuth() botAuth: BotAuthResult,
    @Param('messageId') messageId: string,
    @Body() body: BotPatchTurnUsageDto,
  ) {
    return this.botTurnUsage.patchTurnUsage(botAuth, messageId, body);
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
    return this.replyPolicyService.getReplyPoliciesForBot(agentId);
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
    @Query('scope') scope?: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ) {
    return this.botMessages.getChannelMessages(botAuth, channelId, { botId, threadId, scope, before, limit });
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

  @Post('schedules')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'bot_schedules_create', summary: 'Create a recurring schedule for a bot in a channel' })
  @ApiOkResponse({ description: 'Created schedule' })
  async createSchedule(@BotAuth() botAuth: BotAuthResult, @Body() body: Record<string, unknown>) {
    const botId = String(body.botId || botAuth.botUserId || '').trim();
    if (!botId) throw new BadRequestException('botId is required');
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    const channelId = String(body.channelId || '').trim();
    if (!channelId) throw new BadRequestException('channelId is required');
    const schedule = await this.agentSchedules.createSchedule({
      channelId,
      threadId: typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : null,
      botId,
      createdByUserId: typeof body.createdByUserId === 'string' ? body.createdByUserId : null,
      title: typeof body.title === 'string' ? body.title : null,
      prompt: String(body.prompt || ''),
      scheduleKind: typeof (body.scheduleKind ?? body.kind) === 'string'
        ? ((body.scheduleKind ?? body.kind) as 'interval' | 'cron' | 'once')
        : undefined,
      intervalSec: body.intervalSec !== undefined && body.intervalSec !== null ? Number(body.intervalSec) : undefined,
      cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : null,
      timezone: typeof (body.timezone ?? body.timeZone) === 'string' ? String(body.timezone ?? body.timeZone) : null,
      runAt: typeof body.runAt === 'string' ? body.runAt : null,
      delaySec: body.delaySec !== undefined && body.delaySec !== null ? Number(body.delaySec) : undefined,
      expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
      silent: Boolean(body.silent),
      maxRuns: body.maxRuns === undefined || body.maxRuns === null ? null : Number(body.maxRuns),
    });
    return { ok: true, schedule };
  }

  @Get('schedules')
  @ApiOperation({ operationId: 'bot_schedules_list', summary: 'List schedules for a bot in a channel' })
  @ApiOkResponse({ description: 'Schedule list' })
  async listSchedules(
    @BotAuth() botAuth: BotAuthResult,
    @Query('channelId') channelId: string,
    @Query('botId') rawBotId?: string,
  ) {
    if (!channelId?.trim()) throw new BadRequestException('channelId is required');
    const botId = (rawBotId || botAuth.botUserId || '').trim();
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    const schedules = await this.agentSchedules.listSchedules(channelId.trim(), botId || undefined);
    return { ok: true, schedules };
  }

  @Patch('schedules/:id')
  @ApiOperation({ operationId: 'bot_schedules_update', summary: 'Update or pause/resume a bot schedule' })
  @ApiOkResponse({ description: 'Updated schedule' })
  async updateSchedule(
    @BotAuth() botAuth: BotAuthResult,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const channelId = String(body.channelId || '').trim();
    if (!channelId) throw new BadRequestException('channelId is required');
    const botId = String(body.botId || botAuth.botUserId || '').trim();
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    const schedule = await this.agentSchedules.updateSchedule(
      id,
      channelId,
      {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.title === 'string' || body.title === null ? { title: body.title as string | null } : {}),
        ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
        ...(typeof (body.scheduleKind ?? body.kind) === 'string'
          ? { scheduleKind: (body.scheduleKind ?? body.kind) as 'interval' | 'cron' | 'once' }
          : {}),
        ...(body.intervalSec !== undefined ? { intervalSec: body.intervalSec === null ? null : Number(body.intervalSec) } : {}),
        ...(typeof body.cronExpr === 'string' || body.cronExpr === null ? { cronExpr: body.cronExpr as string | null } : {}),
        ...(typeof (body.timezone ?? body.timeZone) === 'string' ? { timezone: String(body.timezone ?? body.timeZone) } : {}),
        ...(typeof body.runAt === 'string' || body.runAt === null ? { runAt: body.runAt as string | null } : {}),
        ...(body.delaySec !== undefined ? { delaySec: body.delaySec === null ? null : Number(body.delaySec) } : {}),
        ...(typeof body.expiresAt === 'string' || body.expiresAt === null ? { expiresAt: body.expiresAt as string | null } : {}),
        ...(typeof body.silent === 'boolean' ? { silent: body.silent } : {}),
        ...(body.maxRuns !== undefined ? { maxRuns: body.maxRuns === null ? null : Number(body.maxRuns) } : {}),
      },
      botId || undefined,
    );
    return { ok: true, schedule };
  }

  @Delete('schedules/:id')
  @ApiOperation({ operationId: 'bot_schedules_delete', summary: 'Delete a bot schedule' })
  @ApiOkResponse({ description: 'Deleted schedule' })
  async deleteSchedule(
    @BotAuth() botAuth: BotAuthResult,
    @Param('id') id: string,
    @Query('channelId') channelId: string,
    @Query('botId') rawBotId?: string,
  ) {
    if (!channelId?.trim()) throw new BadRequestException('channelId is required');
    const botId = (rawBotId || botAuth.botUserId || '').trim();
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    return this.agentSchedules.deleteSchedule(id, channelId.trim(), botId || undefined);
  }

  @Post('schedules/:id/run')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'bot_schedules_run', summary: 'Trigger a bot schedule immediately' })
  @ApiOkResponse({ description: 'Triggered schedule' })
  async runScheduleNow(
    @BotAuth() botAuth: BotAuthResult,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const channelId = String(body.channelId || '').trim();
    if (!channelId) throw new BadRequestException('channelId is required');
    const botId = String(body.botId || botAuth.botUserId || '').trim();
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Bot credential is not authorized for this agent');
    }
    return this.agentSchedules.triggerNow(id, channelId, botId || undefined);
  }
}
