import { authSchema } from '@bubai/auth';
import { channels, channelMembers, sql } from '@buzz-botmux/db';

// Membership is stored as explicit rows for private channels. Older direct messages
// also encode their human participants in the pipe-separated DM key.
export function channelAccessCondition(userId?: string | typeof authSchema.user.id | null) {
  const publicChannel = sql`(${channels.kind} <> 'dm' AND ${channels.visibility} <> 'private')`;
  if (!userId) return publicChannel;
  return sql`(${publicChannel} OR ${channels.createdByUserId} = ${userId}
    OR EXISTS (SELECT 1 FROM ${channelMembers}
      WHERE ${channelMembers.channelId} = ${channels.id} AND ${channelMembers.userId} = ${userId})
    OR (${channels.kind} = 'dm' AND ('u:' || ${userId}) = ANY(string_to_array(${channels.dmKey}, '|'))))`;
}
