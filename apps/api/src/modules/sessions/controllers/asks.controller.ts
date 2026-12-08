import { Body, Controller, Get, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { WorkspaceAccessGuard } from '../../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../../common/decorators/current-user.decorator.js';
import { AnswerAskDto } from '../dto/ask.dto.js';
import { AsksService } from '../services/asks.service.js';

@ApiTags('Sessions')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/asks')
export class AsksController {
  constructor(private readonly asksService: AsksService) {}

  @Get('pending')
  @ApiOperation({ operationId: 'asks_pending', summary: 'List pending interactive asks in the active workspace' })
  @ApiOkResponse({ description: 'Pending asks list' })
  listPending(@CurrentOrg() orgId: string | null, @CurrentUser() userId: string) {
    return this.asksService.listPendingAsks(orgId, userId);
  }

  @Post('answer')
  @ApiOperation({ operationId: 'asks_answer', summary: 'Submit an answer to a pending ask' })
  @ApiOkResponse({ description: 'Ask answer result' })
  async answerAsk(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() viewerId: string,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @Body() body: AnswerAskDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.asksService.answerAsk(orgId, viewerId, authUserId, body);
    res.status(result.status);
    return result.body;
  }
}
