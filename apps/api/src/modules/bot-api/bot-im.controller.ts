import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { BotAuthResult } from '../../auth/auth.service.js';
import { BotAuthGuard } from '../../auth/guards/bot-auth.guard.js';
import { BotAuth } from '../../common/decorators/bot-auth.decorator.js';
import { BotRoute } from '../../common/decorators/bot-route.decorator.js';
import { ImBridgeProactiveService } from '../workshop/im-bridge-proactive.service.js';
import { BotImSendDto } from './dto/bot-im.dto.js';

@ApiTags('Bot API')
@ApiBearerAuth('botBearerAuth')
@BotRoute()
@UseGuards(BotAuthGuard)
@Controller('api/bot/im')
export class BotImController {
  constructor(private readonly proactive: ImBridgeProactiveService) {}

  private resolveAuthorizedBotId(botAuth: BotAuthResult, rawBotId?: string): string {
    const requested = rawBotId?.trim();
    if (botAuth.method === 'bot-key') {
      if (!botAuth.botUserId) {
        throw new ForbiddenException('Bot credential is missing agent identity');
      }
      if (requested && requested !== botAuth.botUserId) {
        throw new ForbiddenException('Bot credential is not authorized for this agent');
      }
      return botAuth.botUserId;
    }
    const resolved = requested || botAuth.botUserId?.trim();
    if (!resolved) {
      throw new BadRequestException('botId is required');
    }
    return resolved;
  }

  @Get('chats')
  @ApiOperation({
    operationId: 'bot_im_chats_list',
    summary: 'List authorized IM bridge chats for proactive push',
  })
  @ApiOkResponse({ description: 'Authorized IM bridge chat bindings' })
  async listChats(
    @BotAuth() botAuth: BotAuthResult,
    @Query('botId') botId?: string,
    @Query('platform') platform?: string,
    @Query('installationId') installationId?: string,
  ) {
    const resolvedBotId = this.resolveAuthorizedBotId(botAuth, botId);
    const chats = await this.proactive.listAuthorizedChats(resolvedBotId, {
      ...(platform?.trim() ? { platform: platform.trim() } : {}),
      ...(installationId?.trim() ? { installationId: installationId.trim() } : {}),
    });
    return { ok: true, chats };
  }

  @Post('send')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'bot_im_send',
    summary: 'Send a controlled proactive message to an authorized IM bridge chat',
  })
  @ApiOkResponse({ description: 'Proactive IM delivery result' })
  async sendMessage(@BotAuth() botAuth: BotAuthResult, @Body() body: BotImSendDto) {
    const resolvedBotId = this.resolveAuthorizedBotId(botAuth, body.botId);
    return this.proactive.sendProactiveToChat(resolvedBotId, {
      bindingId: body.bindingId,
      externalChatId: body.externalChatId,
      chatName: body.chatName,
      chat: body.chat,
      platform: body.platform,
      installationId: body.installationId,
      content: body.content,
      attachments: body.attachments,
      idempotencyKey: body.idempotencyKey,
    });
  }
}
