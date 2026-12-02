import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { UpdateAgentProfileDto } from './dto/agent.dto.js';
import { ProvisionAgentDto } from './dto/agent-provision.dto.js';
import { AgentProvisionService } from './services/agent-provision.service.js';
import { AgentsService } from './services/agents.service.js';

@ApiTags('Agents')
@ApiBearerAuth('bearerAuth')
@Controller('api/agents')
export class AgentsController {
  constructor(
    private readonly agentsService: AgentsService,
    private readonly provisionService: AgentProvisionService,
  ) {}

  @Get()
  @ApiOperation({ operationId: 'agents_list', summary: 'List visible agents in the active workspace' })
  @ApiOkResponse({ description: 'Agent list' })
  listAgents(@CurrentOrg() orgId: string | null) {
    return this.agentsService.listAgents(orgId);
  }

  @Post('provision')
  @ApiOperation({ operationId: 'agents_provision', summary: 'Create or update an agent and optionally issue a bot key' })
  @ApiOkResponse({ description: 'Provisioned agent details' })
  async provisionAgent(
    @CurrentUser() userId: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentOrg() sessionOrgId: string | null,
    @Body() body: ProvisionAgentDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.provisionService.provisionAgent({
      userId,
      authUserId,
      sessionOrgId,
      body,
    });
    res.status(result.status);
    return result.body;
  }

  @Get(':agentId/activity')
  @NoStore()
  @ApiOperation({ operationId: 'agents_activity', summary: 'List recent messages sent by an agent' })
  @ApiOkResponse({ description: 'Agent activity messages' })
  getAgentActivity(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
    @Query('channelId') channelId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.agentsService.getAgentActivity(agentId, userId, orgId, channelId);
  }

  @Get(':agentId')
  @ApiOperation({ operationId: 'agents_get', summary: 'Get detailed agent profile, sessions, and recent activity' })
  @ApiOkResponse({ description: 'Agent detail' })
  getAgent(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.agentsService.getAgentDetail(agentId, userId, orgId);
  }

  @Patch(':agentId')
  @ApiOperation({ operationId: 'agents_update', summary: 'Update an agent profile' })
  @ApiOkResponse({ description: 'Updated agent detail' })
  updateAgent(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId: string | undefined,
    @Body() body: UpdateAgentProfileDto,
  ) {
    const viewerUserId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.agentsService.updateAgent(agentId, authedUserId, viewerUserId, orgId, body);
  }
}
