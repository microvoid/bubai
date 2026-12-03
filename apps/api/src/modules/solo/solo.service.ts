import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Prisma,
  type ChatPrismaClient,
  type MessageAttachment,
} from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import {
  MessageCreatedEvent,
  type ChannelRow,
  type MessageRow,
} from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import type { CreateSoloChatDto, CreateSoloWorkspaceDto } from './dto/solo.dto.js';

export interface SoloScope {
  userId: string;
  organizationId: string;
}

interface OwnedAgentRow {
  id: string;
  displayName: string | null;
  defaultName: string | null;
}

@Injectable()
export class SoloService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly channelMapper: ChannelMapper,
    private readonly broadcast: BroadcastService,
    private readonly events: EventEmitter2,
  ) {}

  async getOverview(scope: SoloScope) {
    const [workspaces, rows] = await Promise.all([
      this.prisma.soloWorkspace.findMany({
        where: {
          ownerUserId: scope.userId,
          organizationId: scope.organizationId,
        },
        select: { id: true, name: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.ownedAgents(this.prisma, scope),
    ]);
    return {
      workspaces,
      agents: rows.map((a) => ({ id: a.id, name: a.displayName || a.defaultName || a.id })),
    };
  }

  async createWorkspace(scope: SoloScope, body: CreateSoloWorkspaceDto) {
    const name = typeof body?.name === 'string' && body.name.trim();
    if (!this.isId(body?.id) || !name || Array.from(name).length > 120) {
      throw new BadRequestException('A workspace ID and a name of up to 120 characters are required');
    }
    if (body.organizationId !== scope.organizationId) {
      throw new ConflictException('The active community changed');
    }
    const inserted = await this.prisma.soloWorkspace.createMany({
      data: [{ id: body.id, ownerUserId: scope.userId, organizationId: scope.organizationId, name }],
      skipDuplicates: true,
    });
    if (inserted.count > 0) {
      return { status: 201 as const, body: { workspace: { id: body.id, name } } };
    }

    const existing = await this.prisma.soloWorkspace.findFirst({
      where: {
        id: body.id,
        ownerUserId: scope.userId,
        organizationId: scope.organizationId,
      },
    });
    if (!existing) throw new NotFoundException('Workspace unavailable');
    if (existing.name !== name) {
      throw new ConflictException('This workspace ID already has a different name');
    }
    return { status: 200 as const, body: { workspace: { id: existing.id, name } } };
  }

  async createChat(scope: SoloScope, body: CreateSoloChatDto) {
    const files: unknown = body?.attachments ?? [];
    if (
      !Array.isArray(files) ||
      files.length > 16 ||
      files.some((file) => !file || !this.isId((file as { id?: unknown }).id))
    ) {
      throw new BadRequestException('Invalid Solo attachments');
    }
    const fileIds: string[] = files.map((file) => (file as { id: string }).id.toLowerCase());
    if (new Set(fileIds).size !== fileIds.length) {
      throw new BadRequestException('Duplicate Solo attachment');
    }
    if (
      !this.isId(body?.id) ||
      (body.workspaceId != null && !this.isId(body.workspaceId)) ||
      typeof body.agentId !== 'string' ||
      !body.agentId.trim() ||
      typeof body.content !== 'string' ||
      (!body.content.trim() && !fileIds.length)
    ) {
      throw new BadRequestException('A chat ID, assistant, and first message are required');
    }
    if (body.organizationId !== scope.organizationId) {
      throw new ConflictException('The active community changed');
    }

    const id = body.id.toLowerCase();
    const agentId = body.agentId.trim();
    const workspaceId = body.workspaceId?.toLowerCase() ?? null;
    const content = body.content.trim();
    const seedDigest = createHash('sha256')
      .update(JSON.stringify([agentId, workspaceId, content, ...fileIds]))
      .digest('hex');

    const result = await this.prisma.$transaction(async (tx) => {
      const inserted = await tx.channel.createMany({
        data: [
          {
            id,
            name: `solo/${id}`,
            visibility: 'private',
            kind: 'channel',
            organizationId: scope.organizationId,
            createdByUserId: scope.userId,
            soloAgentId: agentId,
            soloTitle: this.startingTitle(content),
            soloSeedDigest: seedDigest,
          },
        ],
        skipDuplicates: true,
      });

      if (inserted.count === 0) {
        const existing = (await tx.channel.findFirst({
          where: {
            id,
            createdByUserId: scope.userId,
            organizationId: scope.organizationId,
          },
        })) as ChannelRow | null;
        if (!existing?.soloAgentId) throw new NotFoundException('Chat unavailable');
        if (existing.soloSeedDigest !== seedDigest) {
          throw new ConflictException('This chat ID is already in use');
        }
        return { channel: existing };
      }

      const channel = (await tx.channel.findUnique({ where: { id } })) as ChannelRow;
      const [agent] = await this.ownedAgents(tx, scope, agentId, true);
      if (!agent) throw new NotFoundException('Assistant unavailable');
      if (workspaceId) {
        const workspaces = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM solo_workspaces
          WHERE id = ${workspaceId}::uuid
            AND owner_user_id = ${scope.userId}
            AND organization_id = ${scope.organizationId}
          FOR SHARE
        `);
        if (workspaces.length === 0) throw new NotFoundException('Workspace unavailable');
        await tx.channel.update({ where: { id }, data: { soloWorkspaceId: workspaceId } });
      }

      let attachments: MessageAttachment[] = [];
      if (fileIds.length) {
        const staged = await tx.$queryRaw<{ name: string; file: MessageAttachment }[]>(Prisma.sql`
          SELECT stored_name AS "name", pending_attachment AS "file"
          FROM uploads
          WHERE private_channel_id = ${id}::uuid
            AND uploaded_by_user_id = ${scope.userId}
            AND organization_id = ${scope.organizationId}
            AND pending_attachment IS NOT NULL
          FOR UPDATE
        `);
        const byId = new Map(staged.map((row) => [row.file.id, row]));
        const selected = fileIds.map((fileId) => {
          const row = byId.get(fileId);
          if (!row) throw new NotFoundException('Draft attachment unavailable');
          return row;
        });
        attachments = selected.map((row) => row.file);
        await tx.upload.updateMany({
          where: { storedName: { in: selected.map((row) => row.name) } },
          data: { pendingAttachment: Prisma.DbNull },
        });
        if (!content) {
          channel.soloTitle = this.startingTitle(attachments[0]!.name);
          await tx.channel.update({ where: { id }, data: { soloTitle: channel.soloTitle } });
        }
      }

      await tx.channelMember.createMany({
        data: [
          { channelId: id, userId: scope.userId },
          { channelId: id, agentId, autoReply: true },
        ],
      });
      const message = (await tx.message.create({
        data: {
          channelId: id,
          senderUserId: scope.userId,
          content,
          attachments: (attachments.length
            ? attachments
            : Prisma.DbNull) as unknown as Prisma.InputJsonValue,
        },
      })) as unknown as MessageRow;
      return { channel: { ...channel, soloWorkspaceId: workspaceId }, message };
    });

    const channelDto = { ...this.channelMapper.toChannelMetadata(result.channel), unreadCount: 0 };
    if (result.message) {
      await this.broadcast.broadcastChannel(
        { type: 'channel.created', payload: channelDto },
        result.channel,
      );
      const formattedMessage = {
        id: result.message.id,
        channelId: result.message.channelId,
        threadId: result.message.threadId || undefined,
        replyToId: result.message.replyToId || undefined,
        senderId: result.message.senderAgentId || result.message.senderUserId || 'u-owner',
        senderRole: result.message.senderAgentId ? ('agent' as const) : ('human' as const),
        content: result.message.content,
        card: result.message.card || undefined,
        attachments: result.message.attachments || undefined,
        botmuxSessionId: result.message.botmuxSessionId || undefined,
        adapterMeta: result.message.adapterMeta || undefined,
        replyCount: 0,
        reactions: [],
        pinned: false,
        createdAt: result.message.createdAt.getTime(),
        updatedAt: result.message.updatedAt?.getTime(),
      };
      await this.events.emitAsync(
        EventNames.MessageCreated,
        new MessageCreatedEvent(result.channel, result.message, formattedMessage, {
          dispatchAgents: true,
          notifyMobile: false,
        }),
      );
    }

    return {
      status: result.message ? (201 as const) : (200 as const),
      body: { channel: channelDto },
    };
  }

  private isId(value: unknown): value is string {
    return typeof value === 'string' && UUID_REGEX.test(value);
  }

  private ownedAgents(
    db: Pick<ChatPrismaClient, '$queryRaw'>,
    { userId, organizationId }: SoloScope,
    agentId?: string,
    forShare = false,
  ): Promise<OwnedAgentRow[]> {
    return db.$queryRaw<OwnedAgentRow[]>(Prisma.sql`
      SELECT
        ap.agent_id AS "id",
        ap.display_name AS "displayName",
        ap.default_name AS "defaultName"
      FROM agent_profiles ap
      INNER JOIN "user" u
        ON u.id = ap.agent_id AND u.kind = 'BOT' AND u.bot_created_by_user_id = ${userId}
      INNER JOIN "member" m
        ON m.user_id = ap.agent_id AND m.organization_id = ${organizationId}
      WHERE ap.owner_user_id = ${userId}
        AND ap.organization_id = ${organizationId}
        AND ap.archived = false
        ${agentId ? Prisma.sql`AND ap.agent_id = ${agentId}` : Prisma.empty}
      ORDER BY ap.created_at ASC, ap.agent_id ASC
      ${forShare ? Prisma.sql`FOR SHARE` : Prisma.empty}
    `);
  }

  private startingTitle(content: string): string {
    const withoutBuzzLink = content.replace(/^(?:buzz:\/\/\S*\s*)+/i, '');
    const permalink = withoutBuzzLink.match(
      /^https?:\/\/[^\s#]+#channel=[^&\s]+&message=[^&\s]+\r?\n+([\s\S]+)$/i,
    );
    const body = permalink?.[1]?.trim() || withoutBuzzLink;
    const prompt = body.replace(/^(?:>[^\n]*(?:\n|$))+/, '').trim();
    const text = (prompt || body.replace(/^>\s?/gm, '')).replace(/\s+/g, ' ');
    return Array.from(text).slice(0, 80).join('').replace(/^[#\s]+/, '').trim() || 'Chat';
  }
}
