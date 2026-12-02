import { Body, Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import {
  CreateSoloChatDto,
  CreateSoloWorkspaceDto,
  SoloChatResponseDto,
  SoloOverviewResponseDto,
  SoloWorkspaceResponseDto,
} from './dto/solo.dto.js';
import { SoloScopeGuard } from './solo-scope.guard.js';
import { SoloService } from './solo.service.js';

@ApiTags('Solo')
@ApiBearerAuth('bearerAuth')
@NoStore()
@UseGuards(SoloScopeGuard)
@Controller('api/solo')
export class SoloController {
  constructor(private readonly service: SoloService) {}

  @Get()
  @ApiOperation({ operationId: 'solo_overview', summary: 'List Solo workspaces and owned assistants' })
  @ApiOkResponse({ type: SoloOverviewResponseDto })
  getOverview(@Req() req: AuthenticatedRequest) {
    return this.service.getOverview(req.bubai!.soloScope!);
  }

  @Post('workspaces')
  @ApiOperation({ operationId: 'solo_create_workspace', summary: 'Create or confirm a Solo workspace' })
  @ApiOkResponse({ type: SoloWorkspaceResponseDto })
  async createWorkspace(
    @Req() req: AuthenticatedRequest,
    @Body() body: CreateSoloWorkspaceDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.createWorkspace(req.bubai!.soloScope!, body);
    res.status(result.status);
    return result.body;
  }

  @Post('chats')
  @ApiOperation({ operationId: 'solo_create_chat', summary: 'Create or confirm a Solo chat' })
  @ApiOkResponse({ type: SoloChatResponseDto })
  async createChat(
    @Req() req: AuthenticatedRequest,
    @Body() body: CreateSoloChatDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.createChat(req.bubai!.soloScope!, body);
    res.status(result.status);
    return result.body;
  }
}
