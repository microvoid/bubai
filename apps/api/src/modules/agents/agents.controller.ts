import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { AllowDeferredWorkspace } from '../../common/decorators/allow-deferred-workspace.decorator.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser, type AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { UpdateAgentProfileDto, UpdateAgentRuntimeDto } from './dto/agent.dto.js';
import { ProvisionAgentDto } from './dto/agent-provision.dto.js';
import { AgentCapabilitiesService } from './services/agent-capabilities.service.js';
import { AgentProvisionService } from './services/agent-provision.service.js';
import { AgentRuntimeService } from './services/agent-runtime.service.js';
import { AgentsService } from './services/agents.service.js';
import { ReplyPolicyService } from './services/reply-policy.service.js';

@ApiTags('Agents')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/agents')
export class AgentsController {
  constructor(
    private readonly agentsService: AgentsService,
    private readonly agentRuntimeService: AgentRuntimeService,
    private readonly provisionService: AgentProvisionService,
    private readonly replyPolicyService: ReplyPolicyService,
    private readonly agentCapabilitiesService: AgentCapabilitiesService,
  ) {}

  @Get()
  @ApiOperation({ operationId: 'agents_list', summary: 'List visible agents in the active workspace' })
  @ApiOkResponse({ description: 'Agent list' })
  listAgents(@CurrentOrg() orgId: string | null) {
    return this.agentsService.listAgents(orgId);
  }

  @Post('provision')
  @AllowDeferredWorkspace()
  @ApiOperation({ operationId: 'agents_provision', summary: 'Create or update an agent and optionally issue a bot key' })
  @ApiOkResponse({ description: 'Provisioned agent details' })
  async provisionAgent(
    @CurrentUser() userId: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentOrg() sessionOrgId: string | null,
    @Body() body: ProvisionAgentDto,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.provisionService.provisionAgent({
      userId,
      authUserId,
      sessionOrgId,
      body,
      verifiedWorkspace: req.bubai?.workspaceAccessVerified,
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

  @Get(':agentId/reply-policies')
  @NoStore()
  @ApiOperation({ operationId: 'agents_reply_policies_get', summary: 'Get global and per-channel reply policies for an agent' })
  @ApiOkResponse({ description: 'Agent reply policies and recent smart-gate decisions' })
  getReplyPolicies(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const viewerUserId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.replyPolicyService.getReplyPolicies(agentId, viewerUserId, orgId);
  }

  @Patch(':agentId/reply-policies')
  @ApiOperation({ operationId: 'agents_reply_policies_update', summary: 'Update global default reply policy for an agent' })
  @ApiOkResponse({ description: 'Updated agent reply policies' })
  updateDefaultReplyPolicy(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Body() body: Record<string, unknown>,
  ) {
    return this.replyPolicyService.updateDefaultReplyPolicy(agentId, authedUserId, orgId, body);
  }

  @Patch(':agentId/channels/:channelRef/reply-policy')
  @ApiOperation({ operationId: 'agents_channel_reply_policy_update', summary: 'Update channel-specific reply policy override for an agent' })
  @ApiOkResponse({ description: 'Updated channel reply policy' })
  updateChannelReplyPolicy(
    @Param('agentId') agentId: string,
    @Param('channelRef') channelRef: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Body() body: Record<string, unknown>,
  ) {
    return this.replyPolicyService.updateChannelReplyPolicy({
      agentId,
      channelRef,
      actingUserId: authedUserId,
      orgId,
      raw: body,
    });
  }

  @Get(':agentId/capabilities')
  @NoStore()
  @ApiOperation({
    operationId: 'agents_capabilities_get',
    summary: 'List installed bot-capability plugins and live sync status for an agent',
  })
  @ApiOkResponse({ description: 'Agent capability plugins and sync summary' })
  getAgentCapabilities(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const viewerUserId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.agentCapabilitiesService.getAgentCapabilities(agentId, viewerUserId, orgId);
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
    return this.agentsService.getAgentDetail(agentId, userId, orgId, authedUserId);
  }

  @Patch(':agentId/runtime')
  @ApiOperation({
    operationId: 'agents_runtime_update',
    summary: 'Remotely hot-switch model, reasoning effort, and service tier for a connected local agent',
  })
  @ApiOkResponse({ description: 'Updated agent detail after local ACK' })
  updateAgentRuntime(
    @Param('agentId') agentId: string,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId: string | undefined,
    @Body() body: UpdateAgentRuntimeDto,
  ) {
    const viewerUserId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.agentRuntimeService.updateAgentRuntime(
      agentId,
      authedUserId,
      viewerUserId,
      orgId,
      body,
    );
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
