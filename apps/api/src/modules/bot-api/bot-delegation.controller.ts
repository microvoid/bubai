import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import multer from 'multer';
import type { BotAuthResult } from '../../auth/auth.service.js';
import { BotAuthGuard } from '../../auth/guards/bot-auth.guard.js';
import { BotAuth } from '../../common/decorators/bot-auth.decorator.js';
import { BotRoute } from '../../common/decorators/bot-route.decorator.js';
import type { UploadedFileInput } from '../uploads/services/uploads.service.js';
import {
  BotDelegationService,
  type BotDelegationCreateDto,
} from './services/bot-delegation.service.js';

interface DiskUploadedFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  path?: string;
}

@ApiTags('Bot API')
@ApiBearerAuth('botBearerAuth')
@BotRoute()
@UseGuards(BotAuthGuard)
@Controller('api/bot')
export class BotDelegationController {
  constructor(private readonly delegationService: BotDelegationService) {}

  @Get('agents')
  @ApiOperation({
    operationId: 'bot_agents_list',
    summary: 'List workspace/channel agents eligible for cross-device delegation',
  })
  @ApiOkResponse({ description: 'Eligible agents for delegation' })
  listDelegatableAgents(
    @BotAuth() botAuth: BotAuthResult,
    @Query('botId') botId?: string,
    @Query('channelId') channelId?: string,
  ) {
    return this.delegationService.listDelegatableAgents(botAuth, { botId, channelId });
  }

  @Post('delegations')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'bot_delegations_create',
    summary: 'Start a server-mediated cross-device delegation to another online bot',
  })
  @ApiOkResponse({ description: 'Dispatched delegation record' })
  createDelegation(
    @BotAuth() botAuth: BotAuthResult,
    @Body() body: BotDelegationCreateDto,
  ) {
    return this.delegationService.createDelegation(botAuth, body);
  }

  @Get('delegations/:delegationId')
  @ApiOperation({
    operationId: 'bot_delegations_get',
    summary: 'Fetch status and result of a cross-device delegation',
  })
  @ApiOkResponse({ description: 'Delegation status and result' })
  getDelegation(
    @BotAuth() botAuth: BotAuthResult,
    @Param('delegationId') delegationId: string,
    @Query('botId') botId?: string,
  ) {
    return this.delegationService.getDelegation(botAuth, delegationId, { botId });
  }

  @Post('delegations/:delegationId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'bot_delegations_cancel',
    summary: 'Cancel an active cross-device delegation',
  })
  @ApiOkResponse({ description: 'Cancellation status' })
  cancelDelegation(
    @BotAuth() botAuth: BotAuthResult,
    @Param('delegationId') delegationId: string,
    @Body() body: { botId?: string; reason?: string },
  ) {
    return this.delegationService.cancelDelegation(botAuth, delegationId, body);
  }

  @Post('delegations/:delegationId/artifacts')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: multer.diskStorage({
        destination: os.tmpdir(),
        filename: (_req, _file, cb) => {
          cb(null, `bubai-del-art-${randomUUID()}`);
        },
      }),
      defParamCharset: 'utf8',
      limits: { fileSize: 64 * 1024 * 1024 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    operationId: 'bot_delegations_upload_artifact',
    summary: 'Upload an output file produced by a delegated target bot',
  })
  async uploadArtifact(
    @BotAuth() botAuth: BotAuthResult,
    @Param('delegationId') delegationId: string,
    @UploadedFile() file: DiskUploadedFile | undefined,
    @Query('botId') botId?: string,
  ) {
    const tempPath = file?.path;
    try {
      const buffer = tempPath ? await fsp.readFile(tempPath) : file?.buffer;
      const resolvedFile: UploadedFileInput | undefined = file
        ? {
            originalname: file.originalname,
            mimetype: file.mimetype,
            size: file.size,
            buffer: buffer ?? Buffer.alloc(0),
          }
        : undefined;
      return await this.delegationService.uploadArtifact(botAuth, delegationId, resolvedFile, {
        botId,
      });
    } finally {
      if (tempPath) {
        await fsp.unlink(tempPath).catch(() => {});
      }
    }
  }

  @Get('delegations/:delegationId/artifacts/:attachmentId')
  @ApiOperation({
    operationId: 'bot_delegations_download_artifact',
    summary: 'Download a delegated artifact uploaded by the remote target bot',
  })
  async downloadArtifact(
    @BotAuth() botAuth: BotAuthResult,
    @Param('delegationId') delegationId: string,
    @Param('attachmentId') attachmentId: string,
    @Query('botId') botId: string | undefined,
    @Res() res: Response,
  ) {
    const artifact = await this.delegationService.downloadArtifact(
      botAuth,
      delegationId,
      attachmentId,
      { botId },
    );
    res.setHeader('Content-Type', artifact.mimeType);
    res.setHeader('Content-Length', String(artifact.size));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
    );
    if (!artifact.stream) {
      res.end();
      return;
    }
    artifact.stream.pipe(res);
  }
}
