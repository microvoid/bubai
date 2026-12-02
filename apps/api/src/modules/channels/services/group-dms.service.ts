import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  channelMembers,
  channelReads,
  channels,
  eq,
  isNull,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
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
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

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

    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('bubai-direct-conversations'), hashtext(${organizationId ?? ''}))`,
      );
      const inCommunity = organizationId
        ? eq(channels.organizationId, organizationId)
        : isNull(channels.organizationId);
      const [source] = sourceId
        ? await tx
            .select()
            .from(channels)
            .where(
              and(
                inCommunity,
                eq(channels.id, sourceId),
                eq(channels.kind, 'dm'),
                isNull(channels.soloAgentId),
              ),
            )
            .for('update')
        : [];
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
      const [existing] = await tx
        .select()
        .from(channels)
        .where(and(inCommunity, eq(channels.dmKey, dmKey)));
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

      const channel =
        existing ??
        (grow
          ? (
              await tx
                .update(channels)
                .set({ dmKey, topic })
                .where(eq(channels.id, source!.id))
                .returning()
            )[0]!
          : (
              await tx
                .insert(channels)
                .values({
                  name: `dm-${randomUUID()}`,
                  kind: 'dm',
                  visibility: 'private',
                  dmKey,
                  topic,
                  organizationId,
                  createdByUserId: actor,
                })
                .returning()
            )[0]!);

      await tx
        .insert(channelMembers)
        .values(
          keys.map((key) =>
            key.startsWith('u:')
              ? { channelId: channel.id, userId: key.slice(2), autoReply: false }
              : { channelId: channel.id, agentId: key.slice(2), autoReply: true },
          ),
        )
        .onConflictDoNothing();
      await tx
        .insert(channelReads)
        .values({ channelId: channel.id, userId: actor, hidden: false })
        .onConflictDoUpdate({
          target: [channelReads.channelId, channelReads.userId],
          set: { hidden: false },
        });
      return {
        channel,
        event: existing ? null : grow ? 'channel.updated' : 'channel.created',
      };
    });
  }
}
