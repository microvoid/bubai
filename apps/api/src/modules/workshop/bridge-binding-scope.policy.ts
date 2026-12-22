import { Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { serializeMessagePreview } from '@bubx/bot-adapters/workshop';

export interface ScopedBindingRef {
  id: string;
  installationId: string;
  platform: string;
  externalChatId: string;
  bubChannelId: string;
}

export interface BindingMessageStats {
  messageCount: number;
  activeTurnCount: number;
  latestCreatedAt: Date | null;
  lastMessagePreview: string | null;
  participantNames: string[];
  fallbackTopic: string | null;
}

interface RawStatsRow {
  messageCount: number | string;
  activeTurnCount: number | string;
  latestCreatedAt: Date | string | null;
  previewContent: string | null;
  previewAttachments: unknown;
  previewSenderName: string | null;
  participantNames: unknown;
  firstTopicContent: string | null;
  firstTopicSenderName: string | null;
}

interface RawSharedStatsRow extends RawStatsRow {
  bindingId: string;
}

interface RawIsolatedStatsRow extends RawStatsRow {
  channelId: string;
}

export interface MessagePageCursor {
  createdAt: Date;
  id: string;
}

function parseParticipantNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed && !names.includes(trimmed)) {
      names.push(trimmed);
      if (names.length >= 3) break;
    }
  }
  return names;
}

function toBindingStats(row: RawStatsRow): BindingMessageStats {
  return {
    messageCount: Number(row.messageCount) || 0,
    activeTurnCount: Number(row.activeTurnCount) || 0,
    latestCreatedAt: row.latestCreatedAt ? new Date(row.latestCreatedAt) : null,
    lastMessagePreview: BridgeBindingScopePolicy.formatMessagePreview(
      row.previewContent,
      row.previewAttachments,
      row.previewSenderName,
    ),
    participantNames: parseParticipantNames(row.participantNames),
    fallbackTopic: BridgeBindingScopePolicy.formatMessagePreview(
      row.firstTopicContent,
      null,
      row.firstTopicSenderName,
      60,
    ),
  };
}

@Injectable()
export class BridgeBindingScopePolicy {
  static formatMessagePreview(
    content: string | null | undefined,
    attachments: unknown,
    senderName?: string | null,
    maxLength = 140,
  ): string | null {
    return serializeMessagePreview(content, {
      attachments,
      bridgeSenderName: senderName,
      maxLength,
    });
  }

  static mergeLastActivityAt(
    bindingActivityAt: Date | null | undefined,
    scopedLatestAt: Date | null | undefined,
  ): Date | null {
    if (bindingActivityAt && scopedLatestAt) {
      return bindingActivityAt.getTime() >= scopedLatestAt.getTime()
        ? bindingActivityAt
        : scopedLatestAt;
    }
    return bindingActivityAt ?? scopedLatestAt ?? null;
  }

  static sortEnrichedBindings<
    T extends { lastActivityAt: Date | null; createdAt: Date },
  >(bindings: T[]): T[] {
    return [...bindings].sort((a, b) => {
      const aAct = a.lastActivityAt?.getTime() ?? null;
      const bAct = b.lastActivityAt?.getTime() ?? null;
      if (aAct !== bAct) {
        if (aAct === null) return 1;
        if (bAct === null) return -1;
        return bAct - aAct;
      }
      return b.createdAt.getTime() - a.createdAt.getTime();
    });
  }

  static async loadIsolatedChannelStats(
    prisma: ChatPrismaClient,
    channelIds: readonly string[],
  ): Promise<Map<string, BindingMessageStats>> {
    const map = new Map<string, BindingMessageStats>();
    const uniqueIds = [...new Set(channelIds)];
    if (uniqueIds.length === 0) return map;

    const valuesSql = Prisma.join(uniqueIds.map((id) => Prisma.sql`(${id}::uuid)`));
    const rows = await prisma.$queryRaw<RawIsolatedStatsRow[]>(Prisma.sql`
      WITH target_channels(channel_id) AS (VALUES ${valuesSql}),
      non_anchor_messages AS (
        SELECT
          m.channel_id, m.id, m.content, m.attachments, m.card, m.sender_agent_id,
          m.adapter_meta->'bridge'->>'senderName' AS sender_name,
          m.created_at
        FROM target_channels tc
        JOIN messages m
          ON m.channel_id = tc.channel_id
         AND m.deleted_at IS NULL
         AND COALESCE(m.adapter_meta->'bridge'->>'isThreadAnchor', 'false') <> 'true'
      ),
      counts AS (
        SELECT
          channel_id,
          COUNT(*)::int AS message_count,
          COUNT(*) FILTER (
            WHERE jsonb_typeof(card) = 'object'
              AND card->>'status' IN ('running', 'waiting_approval')
          )::int AS active_turn_count,
          MAX(created_at) AS latest_created_at
        FROM non_anchor_messages
        GROUP BY channel_id
      ),
      latest_preview AS (
        SELECT DISTINCT ON (channel_id)
          channel_id, content, attachments, sender_name
        FROM non_anchor_messages
        WHERE btrim(content) <> ''
           OR (CASE WHEN jsonb_typeof(attachments) = 'array' THEN jsonb_array_length(attachments) ELSE 0 END) > 0
        ORDER BY channel_id, created_at DESC, id DESC
      ),
      participant_names AS (
        SELECT channel_id, jsonb_agg(sender_name ORDER BY first_seen ASC) AS names
        FROM (
          SELECT channel_id, btrim(sender_name) AS sender_name, MIN(created_at) AS first_seen
          FROM non_anchor_messages
          WHERE sender_agent_id IS NULL AND NULLIF(btrim(sender_name), '') IS NOT NULL
          GROUP BY channel_id, btrim(sender_name)
        ) sub
        GROUP BY channel_id
      ),
      first_topic AS (
        SELECT DISTINCT ON (channel_id)
          channel_id, content, sender_name
        FROM non_anchor_messages
        WHERE sender_agent_id IS NULL AND btrim(content) <> ''
        ORDER BY channel_id, created_at ASC, id ASC
      )
      SELECT
        tc.channel_id::text AS "channelId",
        COALESCE(c.message_count, 0) AS "messageCount",
        COALESCE(c.active_turn_count, 0) AS "activeTurnCount",
        c.latest_created_at AS "latestCreatedAt",
        lp.content AS "previewContent",
        lp.attachments AS "previewAttachments",
        lp.sender_name AS "previewSenderName",
        pn.names AS "participantNames",
        ft.content AS "firstTopicContent",
        ft.sender_name AS "firstTopicSenderName"
      FROM target_channels tc
      LEFT JOIN counts c ON c.channel_id = tc.channel_id
      LEFT JOIN latest_preview lp ON lp.channel_id = tc.channel_id
      LEFT JOIN participant_names pn ON pn.channel_id = tc.channel_id
      LEFT JOIN first_topic ft ON ft.channel_id = tc.channel_id
    `);

    for (const row of rows) {
      map.set(row.channelId, toBindingStats(row));
    }
    return map;
  }

  static async loadSharedBindingStats(
    prisma: ChatPrismaClient,
    bindings: readonly ScopedBindingRef[],
  ): Promise<Map<string, BindingMessageStats>> {
    const map = new Map<string, BindingMessageStats>();
    if (bindings.length === 0) return map;

    const valuesSql = Prisma.join(
      bindings.map(
        (b) =>
          Prisma.sql`(${b.id}::text, ${b.bubChannelId}::uuid, ${b.installationId}::text, ${b.platform}::text, ${b.externalChatId}::text)`,
      ),
    );
    const rows = await prisma.$queryRaw<RawSharedStatsRow[]>(Prisma.sql`
      WITH target_bindings(binding_id, channel_id, installation_id, platform, external_chat_id) AS (
        VALUES ${valuesSql}
      ),
      direct_roots AS (
        SELECT tb.binding_id, m.id AS root_id, m.channel_id
        FROM target_bindings tb
        JOIN messages m
          ON m.channel_id = tb.channel_id
         AND m.thread_id IS NULL
         AND m.deleted_at IS NULL
         AND m.adapter_meta->'bridge'->>'externalChatId' = tb.external_chat_id
         AND (m.adapter_meta->'bridge'->>'installationId' IS NULL OR m.adapter_meta->'bridge'->>'installationId' = tb.installation_id)
         AND (m.adapter_meta->'bridge'->>'provider' IS NULL OR m.adapter_meta->'bridge'->>'provider' = tb.platform)
      ),
      owned_roots AS (
        SELECT binding_id, root_id, channel_id FROM direct_roots
        UNION
        SELECT dr.binding_id, reply.id AS root_id, reply.channel_id
        FROM direct_roots dr
        JOIN messages reply
          ON reply.channel_id = dr.channel_id
         AND reply.thread_id IS NULL
         AND reply.deleted_at IS NULL
         AND reply.adapter_meta->'bridge'->>'externalChatId' IS NULL
         AND COALESCE(
           reply.agent_request_id::text,
           CASE WHEN jsonb_typeof(reply.card) = 'object' THEN reply.card->>'triggerMessageId' ELSE NULL END
         ) = dr.root_id::text
      ),
      non_anchor_messages AS (
        SELECT
          oroot.binding_id, m.id, m.content, m.attachments, m.card, m.sender_agent_id,
          m.adapter_meta->'bridge'->>'senderName' AS sender_name,
          m.created_at
        FROM owned_roots oroot
        JOIN messages m
          ON m.channel_id = oroot.channel_id
         AND m.deleted_at IS NULL
         AND (m.id = oroot.root_id OR m.thread_id = oroot.root_id)
        WHERE COALESCE(m.adapter_meta->'bridge'->>'isThreadAnchor', 'false') <> 'true'
      ),
      counts AS (
        SELECT
          binding_id,
          COUNT(*)::int AS message_count,
          COUNT(*) FILTER (
            WHERE jsonb_typeof(card) = 'object'
              AND card->>'status' IN ('running', 'waiting_approval')
          )::int AS active_turn_count,
          MAX(created_at) AS latest_created_at
        FROM non_anchor_messages
        GROUP BY binding_id
      ),
      latest_preview AS (
        SELECT DISTINCT ON (binding_id)
          binding_id, content, attachments, sender_name
        FROM non_anchor_messages
        WHERE btrim(content) <> ''
           OR (CASE WHEN jsonb_typeof(attachments) = 'array' THEN jsonb_array_length(attachments) ELSE 0 END) > 0
        ORDER BY binding_id, created_at DESC, id DESC
      ),
      participant_names AS (
        SELECT binding_id, jsonb_agg(sender_name ORDER BY first_seen ASC) AS names
        FROM (
          SELECT binding_id, btrim(sender_name) AS sender_name, MIN(created_at) AS first_seen
          FROM non_anchor_messages
          WHERE sender_agent_id IS NULL AND NULLIF(btrim(sender_name), '') IS NOT NULL
          GROUP BY binding_id, btrim(sender_name)
        ) sub
        GROUP BY binding_id
      ),
      first_topic AS (
        SELECT DISTINCT ON (binding_id)
          binding_id, content, sender_name
        FROM non_anchor_messages
        WHERE sender_agent_id IS NULL AND btrim(content) <> ''
        ORDER BY binding_id, created_at ASC, id ASC
      )
      SELECT
        tb.binding_id AS "bindingId",
        COALESCE(c.message_count, 0) AS "messageCount",
        COALESCE(c.active_turn_count, 0) AS "activeTurnCount",
        c.latest_created_at AS "latestCreatedAt",
        lp.content AS "previewContent",
        lp.attachments AS "previewAttachments",
        lp.sender_name AS "previewSenderName",
        pn.names AS "participantNames",
        ft.content AS "firstTopicContent",
        ft.sender_name AS "firstTopicSenderName"
      FROM target_bindings tb
      LEFT JOIN counts c ON c.binding_id = tb.binding_id
      LEFT JOIN latest_preview lp ON lp.binding_id = tb.binding_id
      LEFT JOIN participant_names pn ON pn.binding_id = tb.binding_id
      LEFT JOIN first_topic ft ON ft.binding_id = tb.binding_id
    `);

    for (const row of rows) {
      map.set(row.bindingId, toBindingStats(row));
    }
    return map;
  }

  static async listSharedBindingRootIds(
    prisma: ChatPrismaClient,
    binding: ScopedBindingRef,
    limitPlusOne: number,
    cursor?: MessagePageCursor,
  ): Promise<string[]> {
    const cursorClause = cursor
      ? Prisma.sql`AND (r.created_at < ${cursor.createdAt} OR (r.created_at = ${cursor.createdAt} AND r.id < ${cursor.id}::uuid))`
      : Prisma.empty;
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH direct_roots AS (
        SELECT id
        FROM messages
        WHERE channel_id = ${binding.bubChannelId}::uuid
          AND thread_id IS NULL
          AND deleted_at IS NULL
          AND adapter_meta->'bridge'->>'externalChatId' = ${binding.externalChatId}::text
          AND (adapter_meta->'bridge'->>'installationId' IS NULL OR adapter_meta->'bridge'->>'installationId' = ${binding.installationId}::text)
          AND (adapter_meta->'bridge'->>'provider' IS NULL OR adapter_meta->'bridge'->>'provider' = ${binding.platform}::text)
      )
      SELECT r.id::text AS id
      FROM messages r
      WHERE r.channel_id = ${binding.bubChannelId}::uuid
        AND r.thread_id IS NULL
        AND r.deleted_at IS NULL
        ${cursorClause}
        AND (
          r.id IN (SELECT id FROM direct_roots)
          OR (
            r.adapter_meta->'bridge'->>'externalChatId' IS NULL
            AND COALESCE(
              r.agent_request_id::text,
              CASE WHEN jsonb_typeof(r.card) = 'object' THEN r.card->>'triggerMessageId' ELSE NULL END
            ) IN (SELECT id::text FROM direct_roots)
          )
        )
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${limitPlusOne}::int
    `);
    return rows.map((row) => row.id);
  }

  static async isSharedBindingThreadOwned(
    prisma: ChatPrismaClient,
    binding: ScopedBindingRef,
    threadId: string,
  ): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ ok: number }>>(Prisma.sql`
      WITH direct_roots AS (
        SELECT id
        FROM messages
        WHERE channel_id = ${binding.bubChannelId}::uuid
          AND thread_id IS NULL
          AND deleted_at IS NULL
          AND adapter_meta->'bridge'->>'externalChatId' = ${binding.externalChatId}::text
          AND (adapter_meta->'bridge'->>'installationId' IS NULL OR adapter_meta->'bridge'->>'installationId' = ${binding.installationId}::text)
          AND (adapter_meta->'bridge'->>'provider' IS NULL OR adapter_meta->'bridge'->>'provider' = ${binding.platform}::text)
      )
      SELECT 1 AS ok
      FROM messages r
      WHERE r.id = ${threadId}::uuid
        AND r.channel_id = ${binding.bubChannelId}::uuid
        AND r.thread_id IS NULL
        AND r.deleted_at IS NULL
        AND (
          r.id IN (SELECT id FROM direct_roots)
          OR (
            r.adapter_meta->'bridge'->>'externalChatId' IS NULL
            AND COALESCE(
              r.agent_request_id::text,
              CASE WHEN jsonb_typeof(r.card) = 'object' THEN r.card->>'triggerMessageId' ELSE NULL END
            ) IN (SELECT id::text FROM direct_roots)
          )
        )
      LIMIT 1
    `);
    return rows.length > 0;
  }
}
