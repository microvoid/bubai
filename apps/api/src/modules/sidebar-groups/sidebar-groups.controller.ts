import { Body, Controller, Delete, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import {
  SidebarGroupDeleteResponseDto,
  SidebarGroupMutationDto,
  SidebarGroupResponseDto,
} from './dto/sidebar-group.dto.js';
import { SidebarGroupsService } from './sidebar-groups.service.js';

@ApiTags('Sidebar Groups')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/sidebar-groups')
export class SidebarGroupsController {
  constructor(private readonly service: SidebarGroupsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ operationId: 'sidebar_groups_create', summary: 'Create a sidebar group' })
  @ApiCreatedResponse({ type: SidebarGroupResponseDto })
  create(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Body() body: SidebarGroupMutationDto,
  ) {
    const userId = authedUserId || body.userId?.trim() || 'u-owner';
    return this.service.create(userId, orgId, body.name);
  }

  @Patch(':groupId')
  @ApiOperation({ operationId: 'sidebar_groups_rename', summary: 'Rename a sidebar group' })
  @ApiOkResponse({ type: SidebarGroupResponseDto })
  rename(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Param('groupId') groupId: string,
    @Body() body: SidebarGroupMutationDto,
  ) {
    const userId = authedUserId || body.userId?.trim() || 'u-owner';
    return this.service.rename(userId, orgId, groupId, body.name);
  }

  @Delete(':groupId')
  @ApiOperation({ operationId: 'sidebar_groups_delete', summary: 'Delete a sidebar group' })
  @ApiOkResponse({ type: SidebarGroupDeleteResponseDto })
  remove(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Param('groupId') groupId: string,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.remove(userId, orgId, groupId);
  }
}
