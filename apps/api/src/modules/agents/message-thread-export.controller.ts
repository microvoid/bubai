import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import {
  CurrentUser,
  type AuthenticatedRequest,
} from '../../common/decorators/current-user.decorator.js';
import { MessageThreadExportService } from './services/message-thread-export.service.js';

@ApiTags('Messages')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/messages')
export class MessageThreadExportController {
  constructor(private readonly threadExportService: MessageThreadExportService) {}

  @Get(':messageId/raw-thread')
  @ApiOperation({
    operationId: 'messages_export_raw_thread',
    summary: 'Fetch full native CLI Thread JSON on demand from the connected local agent',
  })
  @ApiOkResponse({ description: 'Raw native thread JSON payload' })
  async exportRawThread(
    @Param('messageId') messageId: string,
    @Query('download') download: string | undefined,
    @Query('userId') queryUserId: string | undefined,
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const viewerUserId = authedUserId || queryUserId?.trim() || 'u-owner';
    const result = await this.threadExportService.exportRawThread({
      messageId,
      actor: authedUserId,
      viewerUserId,
      orgId,
      verifiedWorkspace: req.bubai?.workspaceAccessVerified,
    });

    const safeFilename = result.filename.replace(/[^A-Za-z0-9._-]/g, '_') || 'thread.json';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Bubai-Filename', safeFilename);
    res.setHeader('X-Bubai-Cli-Id', result.cliId);
    res.setHeader('X-Bubai-Session-Id', result.sessionId);
    res.setHeader('X-Bubai-Thread-Format', result.format);
    if (download === '1' || download === 'true') {
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    }
    res.status(HttpStatus.OK).send(result.rawJson);
  }
}
