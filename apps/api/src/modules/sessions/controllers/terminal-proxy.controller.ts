import {
  All,
  BadGatewayException,
  BadRequestException,
  Controller,
  NotFoundException,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { TerminalProxyService } from '../services/terminal-proxy.service.js';

@ApiTags('Sessions')
@ApiBearerAuth('bearerAuth')
@Controller('api/terminal-proxy')
export class TerminalProxyController {
  constructor(private readonly terminalProxy: TerminalProxyService) {}

  @All(':sessionId/*splat')
  @ApiOperation({ operationId: 'terminal_proxy_http', summary: 'Reverse-proxy HTTP traffic to a Botmux web terminal' })
  async proxyHttp(
    @Param('sessionId') sessionId: string,
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!(await this.terminalProxy.canReadTerminalSession(sessionId, orgId, userId))) {
      throw new NotFoundException('Session not found');
    }
    const url = new URL(req.originalUrl, 'http://localhost');
    const upstreamUrl = this.terminalProxy.resolveTerminalUpstreamUrl(url.pathname, url.search);
    if (!upstreamUrl) {
      throw new BadRequestException('Invalid terminal proxy path');
    }
    try {
      await this.terminalProxy.proxyHttpRequest(req, res, upstreamUrl);
    } catch (err) {
      throw new BadGatewayException(
        err instanceof Error ? err.message : 'Terminal proxy failed',
      );
    }
  }
}
