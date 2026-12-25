import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import {
  CreateInviteLinkDto,
  DeleteInviteLinkQueryDto,
  ListInviteLinksQueryDto,
} from './invite-links.dto.js';
import { InviteLinksService } from './invite-links.service.js';

@ApiTags('Invite Links')
@ApiBearerAuth('bearerAuth')
@Controller('api')
export class InviteLinksController {
  constructor(
    @Inject(InviteLinksService) private readonly inviteLinksService: InviteLinksService,
  ) {}

  @Get('workspace/invite-links')
  @UseGuards(WorkspaceAccessGuard)
  @NoStore()
  @ApiOperation({
    operationId: 'workspace_invite_links_list',
    summary: 'List active shareable invite links for a workspace',
  })
  @ApiOkResponse({ description: 'Active workspace invite links' })
  listActiveLinks(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @CurrentOrg() sessionOrgId: string | null,
    @Query() query: ListInviteLinksQueryDto,
  ) {
    return this.inviteLinksService.listActiveLinks(
      actorUserId,
      sessionOrgId,
      query.organizationId,
    );
  }

  @Post('workspace/invite-links')
  @UseGuards(WorkspaceAccessGuard)
  @HttpCode(HttpStatus.CREATED)
  @NoStore()
  @ApiOperation({
    operationId: 'workspace_invite_links_create',
    summary: 'Create a shareable invite link for a workspace',
  })
  @ApiCreatedResponse({ description: 'Created workspace invite link' })
  createLink(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @CurrentOrg() sessionOrgId: string | null,
    @Body() body: CreateInviteLinkDto,
  ) {
    return this.inviteLinksService.createLink(actorUserId, sessionOrgId, body);
  }

  @Delete('workspace/invite-links/:id')
  @UseGuards(WorkspaceAccessGuard)
  @NoStore()
  @ApiOperation({
    operationId: 'workspace_invite_links_revoke',
    summary: 'Revoke a workspace invite link',
  })
  @ApiOkResponse({ description: 'Revoked workspace invite link' })
  revokeLink(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @CurrentOrg() sessionOrgId: string | null,
    @Param('id') id: string,
    @Query() query: DeleteInviteLinkQueryDto,
  ) {
    return this.inviteLinksService.revokeLink(
      actorUserId,
      sessionOrgId,
      id,
      query.organizationId,
    );
  }

  @Get('invite-links/:token')
  @NoStore()
  @ApiOperation({
    operationId: 'invite_links_preview',
    summary: 'Preview a shareable workspace invite link',
  })
  @ApiOkResponse({ description: 'Invite link preview details' })
  previewLink(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @Param('token') token: string,
  ) {
    return this.inviteLinksService.previewLink(actorUserId, token);
  }

  @Post('invite-links/:token/accept')
  @HttpCode(HttpStatus.OK)
  @NoStore()
  @ApiOperation({
    operationId: 'invite_links_accept',
    summary: 'Accept a shareable workspace invite link',
  })
  @ApiOkResponse({ description: 'Joined workspace via invite link' })
  acceptLink(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @Param('token') token: string,
  ) {
    return this.inviteLinksService.acceptLink(actorUserId, token);
  }
}
