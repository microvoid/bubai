import { Controller, Get, Optional, Param, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { AllowTurnUploadAuth } from '../../common/decorators/allow-turn-upload-auth.decorator.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { UploadTurnChannel } from '../../common/decorators/upload-turn-channel.decorator.js';
import { TurnUploadAuthGuard } from '../uploads/guards/turn-upload-auth.guard.js';
import { StaticEmbedEscapePolicy } from './static-embed-escape.policy.js';
import { StaticGatewayService } from './static-gateway.service.js';
import { StaticTextPreviewService } from './static-text-preview.service.js';

@ApiTags('Static Serve')
@ApiBearerAuth('bearerAuth')
@Controller('api/static')
export class StaticGatewayController {
  constructor(
    private readonly service: StaticGatewayService,
    @Optional() private readonly textPreview?: StaticTextPreviewService,
  ) {}

  @Get('open/:installationId/:mount')
  @NoStore()
  @UseGuards(WorkspaceAccessGuard)
  @ApiOperation({
    operationId: 'static_open_root',
    summary: 'Exchange authenticated workspace session for a short-lived isolated static preview URL (mount root)',
  })
  @ApiOkResponse({ description: 'JSON ticket URL when ?format=json' })
  @ApiFoundResponse({ description: '302 redirect to isolated static origin' })
  async openMountRoot(
    @Param('installationId') installationId: string,
    @Param('mount') mount: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() orgId: string | null,
    @Query('format') format: string | undefined,
    @Query('embed') embed: string | undefined,
    @Query('channelId') channelId: string | undefined,
    @Res() res: Response,
  ) {
    const result = await this.service.openSiteResource({
      installationId,
      mount,
      rawRelPath: '',
      authUserId,
      viewerUserId,
      orgId,
      channelId,
      embed: StaticEmbedEscapePolicy.isEmbedRequested(embed),
    });
    if (format === 'json') {
      res.status(200).json(result);
      return;
    }
    res.redirect(302, result.url);
  }

  @Get('open/:installationId/:mount/*path')
  @NoStore()
  @UseGuards(WorkspaceAccessGuard)
  @ApiOperation({
    operationId: 'static_open_path',
    summary: 'Exchange authenticated workspace session for a short-lived isolated static preview URL',
  })
  @ApiOkResponse({ description: 'JSON ticket URL when ?format=json' })
  @ApiFoundResponse({ description: '302 redirect to isolated static origin' })
  async openMountPath(
    @Param('installationId') installationId: string,
    @Param('mount') mount: string,
    @Param('path') rawPath: string | string[],
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() orgId: string | null,
    @Query('format') format: string | undefined,
    @Query('embed') embed: string | undefined,
    @Query('channelId') channelId: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const rawRelPath = Array.isArray(rawPath) ? rawPath.join('/') : (rawPath ?? '');
    if (format === 'text' && this.textPreview) {
      await this.textPreview.serveSiteTextPreview(req, res, {
        installationId,
        mount,
        rawRelPath,
        authUserId,
        viewerUserId,
        orgId,
        channelId,
      });
      return;
    }
    const result = await this.service.openSiteResource({
      installationId,
      mount,
      rawRelPath,
      authUserId,
      viewerUserId,
      orgId,
      channelId,
      embed: StaticEmbedEscapePolicy.isEmbedRequested(embed),
    });
    if (format === 'json') {
      res.status(200).json(result);
      return;
    }
    res.redirect(302, result.url);
  }

  @Get('upload/:storedName')
  @NoStore()
  @AllowTurnUploadAuth()
  @UseGuards(TurnUploadAuthGuard)
  @ApiOperation({
    operationId: 'static_open_upload',
    summary: 'Exchange authenticated upload permission for a 10-minute isolated preview URL',
  })
  @ApiOkResponse({ description: 'JSON preview URL when ?format=json' })
  @ApiFoundResponse({ description: '302 redirect to isolated static upload preview URL' })
  async openUpload(
    @Param('storedName') storedName: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() authOrgId: string | null,
    @UploadTurnChannel() turnChannelId: string | null,
    @Query('format') format: string | undefined,
    @Query('embed') embed: string | undefined,
    @Res() res: Response,
  ) {
    const result = await this.service.openUploadPreview({
      rawStoredName: storedName,
      authUserId,
      viewerUserId,
      authOrgId,
      turnChannelId,
      embed: StaticEmbedEscapePolicy.isEmbedRequested(embed),
    });
    if (format === 'json') {
      res.status(200).json(result);
      return;
    }
    res.redirect(302, result.url);
  }
}
