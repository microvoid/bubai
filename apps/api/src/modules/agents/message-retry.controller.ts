import { Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { TurnRetryService } from './services/turn-retry.service.js';

@ApiTags('Messages')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/messages')
export class MessageRetryController {
  constructor(private readonly turnRetry: TurnRetryService) {}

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
}
