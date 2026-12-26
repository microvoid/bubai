import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { TurnCancelService } from './services/turn-cancel.service.js';
import { TurnRetryService } from './services/turn-retry.service.js';

@ApiTags('Messages')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/messages')
export class MessageRetryController {
  constructor(
    private readonly turnRetry: TurnRetryService,
    private readonly turnCancel: TurnCancelService,
  ) {}

  @Post(':messageId/retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'messages_retry_agent_turn',
    summary: 'Retry a failed or interrupted agent message in-place',
  })
  @ApiOkResponse({ description: 'Updated message reset to running and re-dispatched' })
  retryAgentTurn(
    @Param('messageId') messageId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    return this.turnRetry.retryBotTurn({
      messageId,
      userId,
      orgId,
    });
  }

  @Post(':messageId/continue-relay')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'messages_continue_mention_relay',
    summary: 'Resume an agent-to-agent @mention relay paused by hop checkpoint or loop guard',
  })
  @ApiOkResponse({ description: 'Paused relay marked resumed and target agent turns dispatched' })
  continueMentionRelay(
    @Param('messageId') messageId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
  ) {
    return this.turnRetry.continueMentionRelay({
      messageId,
      userId,
      orgId,
    });
  }

  @Post(':messageId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'messages_cancel_agent_turn',
    summary: 'Gracefully cancel a running agent turn while keeping persistent sessions warm',
  })
  @ApiOkResponse({ description: 'Cancellation dispatched to agent bridge or settled immediately when offline' })
  cancelAgentTurn(
    @Param('messageId') messageId: string,
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Body() body?: { reason?: string },
  ) {
    return this.turnCancel.cancelBotTurn({
      messageId,
      userId,
      orgId,
      reason: body?.reason,
    });
  }
}
