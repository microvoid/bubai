import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { authSchema } from '@bubai/auth';
import {
  agentProfiles,
  and,
  asc,
  channelMembers,
  channels,
  eq,
  inArray,
  isNotNull,
  messages,
  soloWorkspaces,
  uploads,
  type ChatDb,
  type MessageAttachment,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { MessageCreatedEvent } from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { ChannelMapper } from '../channels/mappers/channel.mapper.js';
import type { CreateSoloChatDto, CreateSoloWorkspaceDto } from './dto/solo.dto.js';

export interface SoloScope {
  userId: string;
  organizationId: string;
}

@Injectable()
export class SoloService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly channelMapper: ChannelMapper,
    private readonly broadcast: BroadcastService,
    private readonly events: EventEmitter2,
  ) {}

  async getOverview(scope: SoloScope) {
    const [workspaces, rows] = await Promise.all([
      this.db
        .select({ id: soloWorkspaces.id, name: soloWorkspaces.name })
        .from(soloWorkspaces)
        .where(
          and(
            eq(soloWorkspaces.ownerUserId, scope.userId),
            eq(soloWorkspaces.organizationId, scope.organizationId),
          ),
        )
        .orderBy(asc(soloWorkspaces.createdAt), asc(soloWorkspaces.id)),
      this.ownedAgents(this.db, scope),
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
    const [created] = await this.db
      .insert(soloWorkspaces)
      .values({ id: body.id, ownerUserId: scope.userId, organizationId: scope.organizationId, name })
      .onConflictDoNothing({ target: soloWorkspaces.id })
      .returning();
    if (created) {
      return { status: 201 as const, body: { workspace: { id: created.id, name } } };
    }

    const [existing] = await this.db
      .select()
      .from(soloWorkspaces)
      .where(
        and(
          eq(soloWorkspaces.id, body.id),
          eq(soloWorkspaces.ownerUserId, scope.userId),
          eq(soloWorkspaces.organizationId, scope.organizationId),
        ),
      );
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

    const result = await this.db.transaction(async (tx) => {
      const [channel] = await tx
        .insert(channels)
        .values({
          id,
          name: `solo/${id}`,
          visibility: 'private',
          kind: 'channel',
          organizationId: scope.organizationId,
          createdByUserId: scope.userId,
          soloAgentId: agentId,
          soloTitle: this.startingTitle(content),
          soloSeedDigest: seedDigest,
        })
        .onConflictDoNothing({ target: channels.id })
        .returning();

      if (!channel) {
        const [existing] = await tx
          .select()
          .from(channels)
          .where(
            and(
              eq(channels.id, id),
              eq(channels.createdByUserId, scope.userId),
              eq(channels.organizationId, scope.organizationId),
            ),
          );
        if (!existing?.soloAgentId) throw new NotFoundException('Chat unavailable');
        if (existing.soloSeedDigest !== seedDigest) {
          throw new ConflictException('This chat ID is already in use');
        }
        return { channel: existing };
      }

      const [agent] = await this.ownedAgents(tx, scope, agentId).for('share');
      if (!agent) throw new NotFoundException('Assistant unavailable');
      if (workspaceId) {
        const [workspace] = await tx
          .select({ id: soloWorkspaces.id })
          .from(soloWorkspaces)
          .where(
            and(
              eq(soloWorkspaces.id, workspaceId),
              eq(soloWorkspaces.ownerUserId, scope.userId),
              eq(soloWorkspaces.organizationId, scope.organizationId),
            ),
          )
          .for('share');
        if (!workspace) throw new NotFoundException('Workspace unavailable');
        await tx.update(channels).set({ soloWorkspaceId: workspaceId }).where(eq(channels.id, id));
      }

      let attachments: MessageAttachment[] = [];
      if (fileIds.length) {
        const staged = await tx
          .select({ name: uploads.storedName, file: uploads.pendingAttachment })
          .from(uploads)
          .where(
            and(
              eq(uploads.privateChannelId, id),
              eq(uploads.uploadedByUserId, scope.userId),
              eq(uploads.organizationId, scope.organizationId),
              isNotNull(uploads.pendingAttachment),
            ),
          )
          .for('update');
        const byId = new Map(staged.map((row) => [row.file!.id, row]));
        const selected = fileIds.map((fileId) => {
          const row = byId.get(fileId);
          if (!row) throw new NotFoundException('Draft attachment unavailable');
          return row;
        });
        attachments = selected.map((row) => row.file!);
        await tx
          .update(uploads)
          .set({ pendingAttachment: null })
          .where(
            inArray(
              uploads.storedName,
              selected.map((row) => row.name),
            ),
          );
        if (!content) {
          channel.soloTitle = this.startingTitle(attachments[0]!.name);
          await tx
            .update(channels)
            .set({ soloTitle: channel.soloTitle })
            .where(eq(channels.id, id));
        }
      }

      await tx.insert(channelMembers).values([
        { channelId: id, userId: scope.userId },
        { channelId: id, agentId, autoReply: true },
      ]);
      const [message] = await tx
        .insert(messages)
        .values({
          channelId: id,
          senderUserId: scope.userId,
          content,
          attachments: attachments.length ? attachments : null,
        })
        .returning();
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
    db: Pick<ChatDb, 'select'>,
    { userId, organizationId }: SoloScope,
    agentId?: string,
  ) {
    return db
      .select({
        id: agentProfiles.agentId,
        displayName: agentProfiles.displayName,
        defaultName: agentProfiles.defaultName,
      })
      .from(agentProfiles)
      .innerJoin(
        authSchema.user,
        and(
          eq(authSchema.user.id, agentProfiles.agentId),
          eq(authSchema.user.kind, 'BOT'),
          eq(authSchema.user.botCreatedByUserId, userId),
        ),
      )
      .innerJoin(
        authSchema.member,
        and(
          eq(authSchema.member.userId, agentProfiles.agentId),
          eq(authSchema.member.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(agentProfiles.ownerUserId, userId),
          eq(agentProfiles.organizationId, organizationId),
          eq(agentProfiles.archived, false),
          agentId ? eq(agentProfiles.agentId, agentId) : undefined,
        ),
      )
      .orderBy(asc(agentProfiles.createdAt), asc(agentProfiles.agentId));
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
