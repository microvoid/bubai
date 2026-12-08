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
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { AgentSchedulesService, type ScheduleKind } from './services/agent-schedules.service.js';

@ApiTags('Schedules')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api')
export class AgentSchedulesController {
  constructor(
    private readonly schedules: AgentSchedulesService,
    private readonly channelAccess: ChannelAccessPolicy,
  ) {}

  @Get('agents/:agentId/schedules')
  @NoStore()
  @ApiOperation({ operationId: 'agent_schedules_list', summary: 'List all schedules for an agent in the active workspace' })
  @ApiOkResponse({ description: 'Agent schedule list' })
  async listAgentSchedules(
    @Param('agentId') agentId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    const schedules = await this.schedules.listAgentSchedules(agentId, orgId, userId);
    return { ok: true, schedules };
  }

  @Get('channels/:channelId/schedules')
  @NoStore()
  @ApiOperation({ operationId: 'channel_schedules_list', summary: 'List all bot schedules in a channel' })
  @ApiOkResponse({ description: 'Channel schedule list' })
  async listChannelSchedules(
    @Param('channelId') channelId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    const canRead = await this.channelAccess.channelForHistory(channelId, userId, orgId);
    if (!canRead) throw new ForbiddenException('Not authorized to access this channel');
    const schedules = await this.schedules.listSchedules(channelId);
    return { ok: true, schedules };
  }

  @Post('channels/:channelId/schedules')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'channel_schedules_create', summary: 'Create a bot schedule in a channel' })
  @ApiOkResponse({ description: 'Created schedule' })
  async createChannelSchedule(
    @Param('channelId') channelId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Body() body: Record<string, unknown>,
  ) {
    const canAccess = await this.channelAccess.channelForHistory(channelId, userId, orgId);
    if (!canAccess) throw new ForbiddenException('Not authorized to access this channel');
    const botId = String(body.botId || '').trim();
    if (!botId) throw new BadRequestException('botId is required');
    const schedule = await this.schedules.createSchedule({
      channelId,
      threadId: typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : null,
      botId,
      createdByUserId: userId,
      title: typeof body.title === 'string' ? body.title : null,
      prompt: String(body.prompt || ''),
      scheduleKind: typeof body.scheduleKind === 'string' ? (body.scheduleKind as ScheduleKind) : undefined,
      intervalSec: body.intervalSec !== undefined ? Number(body.intervalSec) : undefined,
      cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : null,
      timezone: typeof body.timezone === 'string' ? body.timezone : null,
      runAt: typeof body.runAt === 'string' ? body.runAt : null,
      expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
      silent: Boolean(body.silent),
      maxRuns: body.maxRuns === undefined || body.maxRuns === null ? null : Number(body.maxRuns),
    });
    return { ok: true, schedule };
  }

  @Patch('schedules/:id')
  @ApiOperation({ operationId: 'schedules_update', summary: 'Update or pause/resume a schedule' })
  @ApiOkResponse({ description: 'Updated schedule' })
  async updateSchedule(
    @Param('id') id: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Body() body: Record<string, unknown>,
  ) {
    const existing = await this.schedules.getScheduleById(id);
    const canAccess = await this.channelAccess.channelForHistory(existing.channelId, userId, orgId);
    if (!canAccess) throw new ForbiddenException('Not authorized to manage this schedule');
    const schedule = await this.schedules.updateSchedule(id, existing.channelId, {
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(body.threadId !== undefined ? { threadId: typeof body.threadId === 'string' ? body.threadId : null } : {}),
      ...(body.title !== undefined ? { title: typeof body.title === 'string' ? body.title : null } : {}),
      ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
      ...(typeof body.scheduleKind === 'string' ? { scheduleKind: body.scheduleKind as ScheduleKind } : {}),
      ...(body.intervalSec !== undefined ? { intervalSec: Number(body.intervalSec) } : {}),
      ...(body.cronExpr !== undefined ? { cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : null } : {}),
      ...(typeof body.timezone === 'string' ? { timezone: body.timezone } : {}),
      ...(body.runAt !== undefined ? { runAt: typeof body.runAt === 'string' ? body.runAt : null } : {}),
      ...(body.expiresAt !== undefined ? { expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null } : {}),
      ...(typeof body.silent === 'boolean' ? { silent: body.silent } : {}),
      ...(body.maxRuns !== undefined ? { maxRuns: body.maxRuns === null ? null : Number(body.maxRuns) } : {}),
    });
    return { ok: true, schedule };
  }

  @Delete('schedules/:id')
  @ApiOperation({ operationId: 'schedules_delete', summary: 'Delete a schedule' })
  @ApiOkResponse({ description: 'Deleted schedule' })
  async deleteSchedule(
    @Param('id') id: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    const existing = await this.schedules.getScheduleById(id);
    const canAccess = await this.channelAccess.channelForHistory(existing.channelId, userId, orgId);
    if (!canAccess) throw new ForbiddenException('Not authorized to manage this schedule');
    return this.schedules.deleteSchedule(id, existing.channelId);
  }

  @Post('schedules/:id/run')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'schedules_run_now', summary: 'Trigger a schedule immediately' })
  @ApiOkResponse({ description: 'Triggered schedule run' })
  async runNow(
    @Param('id') id: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    const existing = await this.schedules.getScheduleById(id);
    const canAccess = await this.channelAccess.channelForHistory(existing.channelId, userId, orgId);
    if (!canAccess) throw new ForbiddenException('Not authorized to manage this schedule');
    return this.schedules.triggerNow(id, existing.channelId);
  }

  @Get('schedules/:id/runs')
  @NoStore()
  @ApiOperation({ operationId: 'schedules_runs_list', summary: 'List recent runs for a schedule' })
  @ApiOkResponse({ description: 'Schedule run history' })
  async listRuns(
    @Param('id') id: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Query('limit') limit?: string,
  ) {
    const existing = await this.schedules.getScheduleById(id);
    const canAccess = await this.channelAccess.channelForHistory(existing.channelId, userId, orgId);
    if (!canAccess) throw new ForbiddenException('Not authorized to access this schedule');
    const runs = await this.schedules.listScheduleRuns(id, limit ? Number(limit) : 20);
    return { ok: true, runs };
  }
}
