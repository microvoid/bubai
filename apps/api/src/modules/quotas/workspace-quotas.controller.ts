import { Body, Controller, Get, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { UpdateWorkspacePlanDto } from './workspace-quota.dto.js';
import { WorkspaceQuotaService } from './workspace-quota.service.js';

@ApiTags('Workspace Quotas')
@ApiBearerAuth('bearerAuth')
@Controller('api')
export class WorkspaceQuotasController {
  constructor(private readonly quotaService: WorkspaceQuotaService) {}

  @Get('workspaces/quota')
  @UseGuards(WorkspaceAccessGuard)
  @NoStore()
  @ApiOperation({
    operationId: 'workspaces_quota_get',
    summary: 'Get active workspace plan limits and live resource usage',
  })
  @ApiOkResponse({ description: 'Active workspace quota snapshot' })
  getWorkspaceQuota(@CurrentOrg() orgId: string | null) {
    return this.quotaService.getQuotaSnapshot(orgId);
  }

  @Patch('admin/workspaces/:organizationId/plan')
  @NoStore()
  @ApiOperation({
    operationId: 'admin_workspaces_plan_update',
    summary: 'Set workspace plan tier, expiry, or limit overrides (platform admin only)',
  })
  @ApiOkResponse({ description: 'Updated workspace quota snapshot' })
  async updateWorkspacePlan(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @Param('organizationId') organizationId: string,
    @Body() body: UpdateWorkspacePlanDto,
  ) {
    const snapshot = await this.quotaService.setWorkspacePlan(actorUserId, organizationId, body);
    return { ok: true, ...snapshot };
  }
}
