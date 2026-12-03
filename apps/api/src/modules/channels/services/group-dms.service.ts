import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';

export type DmChoice = 'ask' | 'include' | 'start-new';

export interface DirectoryPerson {
  id: string;
  role: 'human' | 'agent';
  name: string;
}

export type OpenDmOutcome =
  | { historyChoiceRequired: true }
  | { channel: ChannelRow; event: 'channel.created' | 'channel.updated' | null };

@Injectable()
export class GroupDmsService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async openDirectConversation(
    organizationId: string | null,
    actor: string,
    directory: DirectoryPerson[],
    additions: string[],
    sourceId?: string,
    history: DmChoice = 'ask',
  ): Promise<OpenDmOutcome> {
    const keyOf = (person: DirectoryPerson) =>
      (person.role === 'human' ? 'u:' : 'a:') + person.id;
    const people = new Map(directory.map((person) => [keyOf(person), person]));
    if (!additions.length || additions.some((key) => key.includes('|') || !people.has(key))) {
      throw new BadRequestException('Select a member of this community');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('bubai-direct-conversations'), hashtext(${organizationId ?? ''}))`,
      );
      const sourceRows = sourceId
        ? await tx.$queryRaw<ChannelRow[]>(Prisma.sql`
            SELECT
              id, name, topic,
              ttl_seconds AS "ttlSeconds",
              expires_at AS "expiresAt",
              visibility, kind,
              reply_mode AS "replyMode",
              archived,
              dm_key AS "dmKey",
              solo_agent_id AS "soloAgentId",
              solo_workspace_id AS "soloWorkspaceId",
              solo_title AS "soloTitle",
              solo_seed_digest AS "soloSeedDigest",
              organization_id AS "organizationId",
              created_by_user_id AS "createdByUserId",
              created_at AS "createdAt"
            FROM channels
            WHERE id = ${sourceId}::uuid
              AND kind = 'dm'
              AND solo_agent_id IS NULL
              ${organizationId ? Prisma.sql`AND organization_id = ${organizationId}` : Prisma.sql`AND organization_id IS NULL`}
            FOR UPDATE
          `)
        : [];
      const source = sourceRows[0];
      const actorKey = `u:${actor}`;
      const previous = source?.dmKey?.split('|') ?? [actorKey];
      if (sourceId && (!source || !previous.includes(actorKey))) {
        throw new NotFoundException('DM not found');
      }
      const added = additions.filter((key) => !previous.includes(key));
      if (source && !added.length) return { channel: source, event: null };
      const morePeople = added.some((key) => key.startsWith('u:'));
      const humans = new Set(previous.filter((key) => key.startsWith('u:'))).size;
      if (source && morePeople && humans >= 2 && history === 'ask') {
        return { historyChoiceRequired: true };
      }
      const keys = [...new Set([...previous, ...additions])].sort();
      const dmKey = keys.length === 1 ? [keys[0], keys[0]].join('|') : keys.join('|');
      const existing = (await tx.channel.findFirst({
        where: {
          organizationId: organizationId ?? null,
          dmKey,
        },
      })) as ChannelRow | null;
      const grow = Boolean(source && (!morePeople || (humans >= 2 && history === 'include')));
      const label =
        keys
          .filter((key) => key !== actorKey)
          .map((key) => people.get(key)?.name ?? key.slice(2))
          .join('、') || '自己';
      const topic =
        keys.length > 2
          ? keys.map((key) => people.get(key)?.name ?? key.slice(2)).join('、')
          : `与 ${label} 的私聊`;

      const channel: ChannelRow =
        existing ??
        (grow
          ? ((await tx.channel.update({
              where: { id: source!.id },
              data: { dmKey, topic },
            })) as ChannelRow)
          : ((await tx.channel.create({
              data: {
                name: `dm-${randomUUID()}`,
                kind: 'dm',
                visibility: 'private',
                dmKey,
                topic,
                organizationId,
                createdByUserId: actor,
              },
            })) as ChannelRow));

      await tx.channelMember.createMany({
        data: keys.map((key) =>
          key.startsWith('u:')
            ? { channelId: channel.id, userId: key.slice(2), autoReply: false }
            : { channelId: channel.id, agentId: key.slice(2), autoReply: true },
        ),
        skipDuplicates: true,
      });
      await tx.channelRead.upsert({
        where: { channelId_userId: { channelId: channel.id, userId: actor } },
        create: { channelId: channel.id, userId: actor, hidden: false },
        update: { hidden: false },
      });
      return {
        channel,
        event: existing ? null : grow ? 'channel.updated' : 'channel.created',
      };
    });
  }
}
