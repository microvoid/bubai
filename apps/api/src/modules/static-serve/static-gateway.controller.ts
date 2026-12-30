import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiCreatedResponse, ApiFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import multer from 'multer';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { AllowTurnUploadAuth } from '../../common/decorators/allow-turn-upload-auth.decorator.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { UploadTurnChannel } from '../../common/decorators/upload-turn-channel.decorator.js';
import { TurnUploadAuthGuard } from '../uploads/guards/turn-upload-auth.guard.js';
import { StaticBundleArchiveService } from './static-bundle-archive.service.js';
import {
  MAX_BUNDLE_FILES,
  MAX_BUNDLE_TOTAL_BYTES,
  StaticBundleService,
  type BundleUploadFileInput,
} from './static-bundle.service.js';
import { StaticEmbedEscapePolicy } from './static-embed-escape.policy.js';
import { StaticGatewayService } from './static-gateway.service.js';
import { StaticTextPreviewService } from './static-text-preview.service.js';

interface DiskBundleFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  path?: string;
}

@ApiTags('Static Serve')
@ApiBearerAuth('bearerAuth')
@Controller('api/static')
export class StaticGatewayController {
  constructor(
    private readonly service: StaticGatewayService,
    @Optional() private readonly textPreview?: StaticTextPreviewService,
    @Optional() private readonly bundleService?: StaticBundleService,
    @Optional() private readonly bundleArchive?: StaticBundleArchiveService,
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

  @Post('bundles')
  @HttpCode(HttpStatus.CREATED)
  @NoStore()
  @AllowTurnUploadAuth()
  @UseGuards(TurnUploadAuthGuard)
  @UseInterceptors(
    FilesInterceptor('files', MAX_BUNDLE_FILES, {
      storage: multer.diskStorage({
        destination: os.tmpdir(),
        filename: (_req, _file, cb) => {
          cb(null, `bubai-bundle-${randomUUID()}`);
        },
      }),
      defParamCharset: 'utf8',
      limits: { fileSize: MAX_BUNDLE_TOTAL_BYTES, files: MAX_BUNDLE_FILES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    operationId: 'static_create_bundle',
    summary: 'Upload a persistent multi-file static snapshot bundle for isolated preview',
  })
  @ApiCreatedResponse({ description: 'Hosted snapshot bundle created with preview attachment metadata' })
  async createBundle(
    @UploadedFiles() rawFiles: DiskBundleFile[] | undefined,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() authOrgId: string | null,
    @UploadTurnChannel() turnChannelId: string | null,
    @Body() body: Record<string, string | undefined>,
  ) {
    const files = rawFiles ?? [];
    try {
      const inputs: BundleUploadFileInput[] = files.map((file) => ({
        originalname: file.originalname,
        mimetype: file.mimetype,
        size: file.size,
        ...(file.path ? { tempPath: file.path } : { buffer: file.buffer ?? Buffer.alloc(0) }),
      }));
      return await this.bundleService!.createBundle({
        files: inputs,
        pathsJson: typeof body?.paths === 'string' ? body.paths : undefined,
        name: typeof body?.name === 'string' ? body.name : undefined,
        entryFile: typeof body?.entryFile === 'string' ? body.entryFile : undefined,
        kind: typeof body?.kind === 'string' ? body.kind : undefined,
        botId: typeof body?.botId === 'string' ? body.botId : undefined,
        authUserId,
        viewerUserId,
        authOrgId,
        turnChannelId,
        formChannelId: typeof body?.channelId === 'string' ? body.channelId : undefined,
      });
    } finally {
      await Promise.allSettled(
        files
          .map((file) => file.path)
          .filter((p): p is string => Boolean(p))
          .map((p) => fsp.unlink(p)),
      );
    }
  }

  @Get('bundle/:bundleId')
  @NoStore()
  @UseGuards(WorkspaceAccessGuard)
  @ApiOperation({
    operationId: 'static_open_bundle_root',
    summary: 'Exchange authenticated workspace session for a short-lived hosted snapshot preview URL (entry file)',
  })
  @ApiOkResponse({ description: 'JSON ticket URL when ?format=json' })
  @ApiFoundResponse({ description: '302 redirect to isolated static bundle origin' })
  async openBundleRoot(
    @Param('bundleId') bundleId: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() orgId: string | null,
    @Query('format') format: string | undefined,
    @Query('embed') embed: string | undefined,
    @Res() res: Response,
  ) {
    if (format === 'download' && this.bundleArchive) {
      await this.bundleArchive.serveBundleDownload(res, {
        bundleId,
        authUserId,
        viewerUserId,
        orgId,
      });
      return;
    }
    if (format === 'text') {
      await this.bundleService!.serveBundleTextPreview(res, {
        bundleId,
        rawRelPath: '',
        authUserId,
        viewerUserId,
        orgId,
      });
      return;
    }
    const result = await this.bundleService!.openBundleResource({
      bundleId,
      rawRelPath: '',
      authUserId,
      viewerUserId,
      orgId,
      embed: StaticEmbedEscapePolicy.isEmbedRequested(embed),
    });
    if (format === 'json') {
      res.status(200).json(result);
      return;
    }
    res.redirect(302, result.url);
  }

  @Get('bundle/:bundleId/*path')
  @NoStore()
  @UseGuards(WorkspaceAccessGuard)
  @ApiOperation({
    operationId: 'static_open_bundle_path',
    summary: 'Exchange authenticated workspace session for a short-lived hosted snapshot file preview URL',
  })
  @ApiOkResponse({ description: 'JSON ticket URL when ?format=json' })
  @ApiFoundResponse({ description: '302 redirect to isolated static bundle origin' })
  async openBundlePath(
    @Param('bundleId') bundleId: string,
    @Param('path') rawPath: string | string[],
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() orgId: string | null,
    @Query('format') format: string | undefined,
    @Query('embed') embed: string | undefined,
    @Res() res: Response,
  ) {
    const rawRelPath = Array.isArray(rawPath) ? rawPath.join('/') : (rawPath ?? '');
    if (format === 'download' && this.bundleArchive) {
      await this.bundleArchive.serveBundleDownload(res, {
        bundleId,
        authUserId,
        viewerUserId,
        orgId,
      });
      return;
    }
    if (format === 'text') {
      await this.bundleService!.serveBundleTextPreview(res, {
        bundleId,
        rawRelPath,
        authUserId,
        viewerUserId,
        orgId,
      });
      return;
    }
    const result = await this.bundleService!.openBundleResource({
      bundleId,
      rawRelPath,
      authUserId,
      viewerUserId,
      orgId,
      embed: StaticEmbedEscapePolicy.isEmbedRequested(embed),
    });
    if (format === 'json') {
      res.status(200).json(result);
      return;
    }
    res.redirect(302, result.url);
  }
}
