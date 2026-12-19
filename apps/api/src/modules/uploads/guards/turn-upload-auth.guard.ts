import path from 'node:path';
import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type {
  AsyncAgentTurnContext,
  ChatPrismaClient,
  MessageAttachment,
  MessageCardData,
} from '@bubai/db';
import { AuthService } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import { TurnTimeoutPolicy } from '../../../common/constants/turn-timeout.util.js';
import type { AuthenticatedRequest } from '../../../common/decorators/current-user.decorator.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';

interface TurnMessageRecord {
  channelId: string;
  threadId: string | null;
  replyToId?: string | null;
  deletedAt?: Date | null;
  senderAgentId: string | null;
  agentRequestId: string | null;
  content?: string | null;
  card: MessageCardData | null;
  attachments: MessageAttachment[] | null;
  adapterMeta: Record<string, unknown> | null;
}

@Injectable()
export class TurnUploadAuthGuard implements CanActivate {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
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
    const turnAllowed = Boolean(
      turn?.running || (req.method === 'POST' && turn?.recoverableServerTimeout),
    );
    if (
      !turn?.senderAgentId ||
      !turnAllowed ||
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
      const rawParam = req.params?.path ?? req.params?.filename;
      const rawPath = Array.isArray(rawParam) ? rawParam.join('/') : rawParam || '';
      let decodedPath = rawPath;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        decodedPath = rawPath;
      }
      const filename = path.basename(decodedPath);
      const upload = await this.prisma.upload.findUnique({
        where: { storedName: filename },
      });

      const matchesFile = (
        msg: Pick<TurnMessageRecord, 'channelId' | 'attachments'> | null,
      ) =>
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
        source?.channelId === turn.channelId &&
        turn.attachmentSourceId &&
        turn.attachmentSourceId !== sourceId &&
        (!turn.triggerMessageId || sourceId === turn.triggerMessageId)
          ? await this.findMessage(turn.attachmentSourceId)
          : null;

      let matched = matchesFile(source) || matchesFile(inheritedSource);
      if (
        !matched &&
        source?.channelId === turn.channelId &&
        source.replyToId &&
        UUID_REGEX.test(source.replyToId)
      ) {
        const replyTarget = await this.findMessage(source.replyToId);
        matched = matchesFile(replyTarget);
      }
      if (!matched && source?.channelId === turn.channelId) {
        const rawCtxIds = (
          source.adapterMeta as { bridge?: { contextAttachmentMessageIds?: unknown } } | null
        )?.bridge?.contextAttachmentMessageIds;
        const ctxIds = Array.isArray(rawCtxIds)
          ? rawCtxIds
              .filter((id): id is string => typeof id === 'string' && UUID_REGEX.test(id))
              .slice(0, 16)
          : [];
        if (ctxIds.length > 0) {
          const ctxRows = await this.prisma.message.findMany({
            where: {
              id: { in: ctxIds },
              channelId: turn.channelId,
              threadId: source.threadId ?? null,
              deletedAt: null,
            },
            select: { channelId: true, attachments: true },
          });
          matched = ctxRows.some((row) =>
            matchesFile({
              channelId: row.channelId,
              attachments: (row.attachments as unknown as MessageAttachment[] | null) ?? null,
            }),
          );
        }
      }

      if (!upload || upload.organizationId !== (org ?? null) || !matched) {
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
    const active = await this.prisma.asyncAgentTurn.findUnique({
      where: { id: turnId },
    });
    if (active && !active.settledSilently) {
      const ctx = active.context as unknown as AsyncAgentTurnContext;
      return {
        channelId: active.channelId,
        senderAgentId: ctx.botId,
        running: true,
        recoverableServerTimeout: false,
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
      recoverableServerTimeout: TurnTimeoutPolicy.isRecoverableServerTimeoutMessage(row),
      triggerMessageId: row.card?.triggerMessageId ?? null,
      attachmentSourceId: row.card?.attachmentSourceId ?? row.agentRequestId ?? null,
    };
  }

  private async findMessage(messageId: string): Promise<TurnMessageRecord | null> {
    const row = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        channelId: true,
        threadId: true,
        replyToId: true,
        deletedAt: true,
        senderAgentId: true,
        agentRequestId: true,
        content: true,
        card: true,
        attachments: true,
        adapterMeta: true,
      },
    });
    if (!row || (row as { deletedAt?: Date | null }).deletedAt) return null;
    return (row as unknown as TurnMessageRecord | null) ?? null;
  }
}
