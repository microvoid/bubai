import { Controller, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { SessionsService } from '../services/sessions.service.js';

@ApiTags('Sessions')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/sessions')
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Get(':sessionId/write-link')
  @ApiOperation({ operationId: 'sessions_write_link', summary: 'Get proxied or direct terminal write link' })
  @ApiOkResponse({ description: 'Terminal write link URL' })
  getWriteLink(
    @Param('sessionId') sessionId: string,
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Req() req: Request,
  ) {
    const protocol = req.protocol || 'http';
    const host = req.get('host') || '127.0.0.1';
    return this.sessionsService.getWriteLink(sessionId, orgId, userId, `${protocol}://${host}`);
  }

  @Post(':sessionId/:op')
  @ApiOperation({ operationId: 'sessions_action', summary: 'Run restart, close, or resume on a session' })
  @ApiOkResponse({ description: 'Session action result' })
  async runSessionAction(
    @Param('sessionId') sessionId: string,
    @Param('op') op: string,
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.sessionsService.runSessionAction(sessionId, op, orgId, userId);
    res.status(result.status);
    return result.body;
  }

  @Get(':sessionId/history')
  @ApiOperation({ operationId: 'sessions_history', summary: 'Get Botmux and local message history for a session' })
  @ApiOkResponse({ description: 'Session history payload' })
  async getHistory(
    @Param('sessionId') sessionId: string,
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.sessionsService.getSessionHistory(sessionId, orgId, userId);
    res.status(result.status);
    return result.body;
  }
}
