import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { asyncAgentTurns, eq, messages, uploads, type ChatDb } from '@buzz-botmux/db';
import { AuthService } from '../../../auth/auth.service.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { AuthenticatedRequest } from '../../../common/decorators/current-user.decorator.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';

@Injectable()
export class TurnUploadAuthGuard implements CanActivate {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly channelAccess: ChannelAccessPolicy,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const rawTurnId = req.headers['x-bubai-turn'];
    const turnId = Array.isArray(rawTurnId) ? rawTurnId[0] : rawTurnId;
    if (!turnId) {
      return true;
    }

    if (!UUID_REGEX.test(turnId)) {
      throw new BadRequestException('Invalid turn');
    }

    const bot = await this.authService.verifyBotRequest(req.headers, null);
    if (!bot.ok) {
      throw new UnauthorizedException('Unauthorized');
    }

    const turn = await this.resolveTurn(turnId);
    if (
      !turn?.senderAgentId ||
      !turn.running ||
      (bot.method === 'bot-key' &&
        (bot.botUserId !== turn.senderAgentId ||
          !(await this.channelAccess.isBotChannelMember(turn.channelId, turn.senderAgentId))))
    ) {
      throw new ForbiddenException('Forbidden');
    }

    const org = await this.channelAccess.getChannelOrgId(turn.channelId);

    if (req.method === 'GET') {
      const rawSourceId = req.headers['x-bubai-source'];
      const sourceId = Array.isArray(rawSourceId) ? rawSourceId[0] : rawSourceId;
      if (!sourceId || !UUID_REGEX.test(sourceId)) {
        throw new BadRequestException('Invalid source');
      }
      const source = await this.findMessage(sourceId);
      const rawFilename = req.params?.filename;
      const filename = decodeURIComponent(
        Array.isArray(rawFilename) ? rawFilename[0] || '' : rawFilename || '',
      );
      const [upload] = await this.db
        .select()
        .from(uploads)
        .where(eq(uploads.storedName, filename))
        .limit(1);

      const matchesFile = (msg: typeof messages.$inferSelect | undefined) =>
        msg?.channelId === turn.channelId &&
        Boolean(
          msg.attachments?.some(
            (a) =>
              filename ===
              `${a.id}-${a.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120)}`,
          ),
        );

      const inheritedSource =
        !matchesFile(source) &&
        turn.attachmentSourceId &&
        turn.attachmentSourceId !== sourceId &&
        (!turn.triggerMessageId || sourceId === turn.triggerMessageId)
          ? await this.findMessage(turn.attachmentSourceId)
          : undefined;

      if (
        !upload ||
        upload.organizationId !== (org ?? null) ||
        (!matchesFile(source) && !matchesFile(inheritedSource))
      ) {
        throw new ForbiddenException('Forbidden');
      }
    }

    req.bubai = req.bubai ?? {
      authUserId: null,
      authOrgId: null,
      authenticated: false,
    };
    req.bubai.authUserId = null;
    req.bubai.authOrgId = org ?? null;
    req.bubai.uploadTurnChannelId = turn.channelId;
    return true;
  }

  private async resolveTurn(turnId: string) {
    const [active] = await this.db
      .select()
      .from(asyncAgentTurns)
      .where(eq(asyncAgentTurns.id, turnId))
      .limit(1);
    if (active && !active.settledSilently) {
      const ctx = active.context;
      return {
        channelId: active.channelId,
        senderAgentId: ctx.botId,
        running: true,
        triggerMessageId: ctx.triggerMessageId ?? null,
        attachmentSourceId: ctx.attachmentSourceId ?? ctx.agentRequestId ?? null,
      };
    }

    const row = await this.findMessage(turnId);
    if (!row?.senderAgentId) return null;
    return {
      channelId: row.channelId,
      senderAgentId: row.senderAgentId,
      running: row.card?.status === 'running',
      triggerMessageId: row.card?.triggerMessageId ?? null,
      attachmentSourceId: row.agentRequestId ?? null,
    };
  }

  private async findMessage(messageId: string) {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .limit(1);
    return row;
  }
}
