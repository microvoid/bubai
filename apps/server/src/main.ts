/**
 * Group chat server powered by Bun + Hono + Drizzle/PGlite (agentes-chat architecture)
 * bridged to local Botmux daemon (/api/* + /events SSE + /api/asks/* + /api/sessions/:sid/*).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { soloRoutes } from './solo';
import { profileStatusRoutes } from './profile-status';
import { reminderRoutes } from './message-reminders';
import { cors } from 'hono/cors';
import type { ServerWebSocket } from 'bun';
import {
  openChatDatabase,
  runWithDbMetrics,
  channels,
  channelReads,
  threadReads,
  channelMembers,
  messages,
  messageReactions,
  messagePins,
  botmuxBindings,
  agentProfiles,
  asyncAgentTurns,
  type AsyncAgentTurnContext,
  sidebarGroups,
  pushDevices,
  profileStatuses,
  uploads,
  eq,
  asc,
  desc,
  and,
  lt,
  gt,
  isNull,
  isNotNull,
  inArray,
  ilike,
  sql,
  type MessageAttachment,
  type MessageCardData,
} from '@buzz-botmux/db';
import {
  describeBotmuxTurnFailure,
  formatLegacyBotmuxTurnFailure,
  isIdleLocalAntigravitySession,
  isLocalAntigravitySession,
  isLocalBotmuxEndpoint,
  type BotmuxSession,
  type BuzzTurnContext,
  type DashboardAskAnswerRequest,
} from '@bubx/bot-adapters/botmux/client';
import { readTurnProgress } from '@bubx/bot-adapters/botmux/progress';
import {
  finalizeProgressSnapshot,
  normalizeProgressSnapshot,
  progressSnapshotEquals,
  type AgentProgressSnapshot,
} from '@bubx/bot-adapters/progress';
import { readAntigravityTurnOutcome } from './antigravity-result';
import {
  buildProxiedTerminalUrl,
  proxyTerminalHttpRequest,
  resolveTerminalUpstreamUrl,
} from './terminal-proxy';
import { AUTH_DDL, authSchema, botCredentials } from '@bubai/auth';
import { loadActivityMarks, markedActivityCount, setActivityRead } from './activity-read';
import { openDirectConversation, type DmChoice } from './group-dms';
import { sessionChannelAccess } from './session-access';
import { toolPermissionTurns } from './tool-permission-turns';
import { createUploadStorage } from './storage';
import {
  buildSessionHeaders,
  createServerAuth,
  passwordAuthEnabled,
  resolveDisplayName,
  resolveRequestIdentity,
  resolveTrustedOrigins,
  verifyBotRequest,
} from './auth';
import { AgentDispatcher } from './adapters/dispatcher';
import { BotmuxAgentAdapter } from './adapters/botmux-adapter';
import { BotGatewayAdapter, type BotGatewayWsData } from './adapters/gateway-adapter';
import { WebhookAgentAdapter, validateWebhookUrl } from './adapters/webhook-adapter';
import type { AgentRegistrationInput, ResolvedAgent } from './adapters/types';
import {
  getAgentMentionHop,
  mergeAgentMentionHop,
  parseMaxAgentMentionHops,
  selectAgentReplyTargets,
  type StructuredMention,
} from './agent-mentions';
import {
  parseTurnReactionConfig,
  resolveSettledTurnReaction,
  resolveWorkingTurnReaction,
  type TurnReactionTerminalStatus,
  type TurnReactionTransition,
} from './turn-reactions';

import { archiveExpiredChannels } from './temporary-channels';
import { channelCanvas } from './channel-canvas';
import { channelAccessCondition } from './channel-access';
import { acknowledgeVisibleRoots, messageActivityAt, unreadRootCondition, type VisibleRoot } from './visible-reads';

const PORT = Number(process.env.PORT || 4000);
const BIND_HOST = process.env.BUBAI_BIND_HOST || undefined;
const AUTH_REQUIRED = process.env.BUBAI_AUTH_REQUIRED !== 'false';
const BOTMUX_DISABLED = process.env.BOTMUX_DISABLED === 'true';
const BOTMUX_ENDPOINT = process.env.BOTMUX_ENDPOINT || 'http://127.0.0.1:7891';
const BOTMUX_TOKEN = process.env.BOTMUX_TOKEN;
const BUZZ_BOT_TOKEN = process.env.BUZZ_BOT_TOKEN;
const BUZZ_SEND_CLI_PATH = path.resolve(import.meta.dir, '../../../scripts/buzz-send.mjs');
const CONTEXT_HISTORY_LIMIT = Math.min(
  Math.max(Number(process.env.BUZZ_CONTEXT_LIMIT || 20), 1),
  50
);
const THREAD_ANCESTOR_HISTORY_LIMIT = Math.min(
  Math.max(Number(process.env.BUZZ_THREAD_ANCESTOR_LIMIT ?? 8), 0),
  CONTEXT_HISTORY_LIMIT
);
const THREAD_REPLY_PREVIEW_LIMIT = 5;
const BOTMUX_RESULT_POLL_MS = 2000;
const BOTMUX_RESULT_GRACE_MS = 10_000;
const configuredBotTurnTimeoutMs = Number(process.env.BUBAI_BOT_TURN_TIMEOUT_MS);
const BOT_TURN_TIMEOUT_MS = Number.isSafeInteger(configuredBotTurnTimeoutMs) && configuredBotTurnTimeoutMs > 0
  ? configuredBotTurnTimeoutMs
  : undefined;
const BOTMUX_TRIGGER_SUMMARY_PREFIX = 'triggerId: ';
const isLocalBotmux = isLocalBotmuxEndpoint(BOTMUX_ENDPOINT);
const BOT_TURN_TERMINAL_STATUSES = ['completed', 'failed', 'interrupted', 'timeout', 'dispatch_failed'] as const;
const MAX_AGENT_MENTION_HOPS = parseMaxAgentMentionHops(process.env.BUBAI_MAX_AGENT_MENTION_HOPS);
const TURN_REACTION_CONFIG = parseTurnReactionConfig();
const MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BotTurnCompletion = {
  attachments?: MessageAttachment[];
  content: string;
  status: (typeof BOT_TURN_TERMINAL_STATUSES)[number];
  adapterMeta?: Record<string, unknown>;
};

const REPLY_MODES = [
  'follow_source',
  'always_thread',
  'always_main',
  'dm_main_channel_thread',
] as const;
type ReplyMode = (typeof REPLY_MODES)[number];

function parseReplyMode(value: unknown, fallback: ReplyMode = 'follow_source'): ReplyMode {
  return typeof value === 'string' && (REPLY_MODES as readonly string[]).includes(value)
    ? (value as ReplyMode)
    : fallback;
}

const DEFAULT_REPLY_MODE: ReplyMode = parseReplyMode(process.env.BUZZ_REPLY_MODE, 'follow_source');

function resolveReplyThreadId(
  replyMode: ReplyMode,
  channelKind: string | undefined,
  incomingThreadId: string | undefined,
  triggerMessageId: string
): string | null {
  switch (replyMode) {
    case 'always_main':
      return null;
    case 'always_thread':
      return incomingThreadId || triggerMessageId;
    case 'dm_main_channel_thread':
      return channelKind === 'dm'
        ? incomingThreadId || null
        : incomingThreadId || triggerMessageId;
    case 'follow_source':
    default:
      return incomingThreadId || null;
  }
}
const uploadStorage = createUploadStorage();
const STATIC_DIR = process.env.STATIC_DIR?.trim()
  ? path.resolve(process.env.STATIC_DIR.trim())
  : '';

const { db, driver: dbDriver } = await openChatDatabase({ beforeDdl: AUTH_DDL });
const auth = createServerAuth({ db, port: PORT });

const botmuxAdapter = new BotmuxAgentAdapter({
  db,
  endpoint: BOTMUX_ENDPOINT,
  token: BOTMUX_TOKEN,
  enabled: !BOTMUX_DISABLED,
});
const webhookAdapter = new WebhookAgentAdapter();
interface ActiveWorkingTurnRecord extends AsyncAgentTurnContext {
  turnId: string;
  channelId: string;
}

async function applyTurnReactionTransition(params: {
  triggerMessageId?: string | null;
  channel: ChannelRow | string;
  botId: string;
  transition: TurnReactionTransition | null;
}) {
  const { triggerMessageId, channel, botId, transition } = params;
  if (!transition || !triggerMessageId || !MESSAGE_ID_PATTERN.test(triggerMessageId)) return;

  try {
    let changed = false;
    if (transition.removeEmoji) {
      const deleted = await db
        .delete(messageReactions)
        .where(
          and(
            eq(messageReactions.messageId, triggerMessageId),
            eq(messageReactions.userId, botId),
            eq(messageReactions.emoji, transition.removeEmoji),
          ),
        )
        .returning({ emoji: messageReactions.emoji });
      if (deleted.length > 0) changed = true;
    }

    if (transition.addEmoji) {
      const [targetMsg] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, triggerMessageId), isNull(messages.deletedAt)))
        .limit(1);
      if (targetMsg) {
        const inserted = await db
          .insert(messageReactions)
          .values({
            messageId: triggerMessageId,
            userId: botId,
            emoji: transition.addEmoji,
          })
          .onConflictDoNothing()
          .returning({ emoji: messageReactions.emoji });
        if (inserted.length > 0) changed = true;
      }
    }

    if (changed) {
      const reactions = (await getReactionsForMessages([triggerMessageId])).get(triggerMessageId) || [];
      await broadcastChannel(
        { type: 'reaction.updated', payload: { messageId: triggerMessageId, reactions } },
        channel,
      );
    }
  } catch (err) {
    console.error('[Server] Turn reaction update failed:', err);
  }
}

async function markTurnReactionWorking(params: {
  triggerMessageId?: string | null;
  channel: ChannelRow | string;
  botId: string;
  useAsyncPush: boolean;
}) {
  const transition = resolveWorkingTurnReaction(TURN_REACTION_CONFIG, {
    useAsyncPush: params.useAsyncPush,
  });
  await applyTurnReactionTransition({
    triggerMessageId: params.triggerMessageId,
    channel: params.channel,
    botId: params.botId,
    transition,
  });
}

async function settleTurnReaction(params: {
  triggerMessageId?: string | null;
  channel: ChannelRow | string;
  botId: string;
  status: TurnReactionTerminalStatus;
  useAsyncPush: boolean;
}) {
  const transition = resolveSettledTurnReaction(TURN_REACTION_CONFIG, params.status, {
    useAsyncPush: params.useAsyncPush,
  });
  await applyTurnReactionTransition({
    triggerMessageId: params.triggerMessageId,
    channel: params.channel,
    botId: params.botId,
    transition,
  });
}

const activeWorkingTurns = new Map<string, ActiveWorkingTurnRecord>();

async function findAsyncTurn(turnId: string, includeSettled = false): Promise<ActiveWorkingTurnRecord | undefined> {
  const active = activeWorkingTurns.get(turnId);
  if (active) return active;
  const [saved] = await db.select().from(asyncAgentTurns).where(and(
    eq(asyncAgentTurns.id, turnId),
    includeSettled ? undefined : eq(asyncAgentTurns.settledSilently, false),
  ));
  if (saved) return { ...saved.context, turnId: saved.id, channelId: saved.channelId };
}

function toPublicWorkingTurn(turn: ActiveWorkingTurnRecord) {
  return {
    turnId: turn.turnId,
    channelId: turn.channelId,
    threadId: turn.threadId,
    botId: turn.botId,
    botName: turn.botName,
    startedAt: turn.startedAt,
    phase: turn.phase,
    ...(turn.progress ? { progress: turn.progress } : {}),
  };
}

async function clearWorkingTurnsForAgents(agentIds: string[]) {
  if (!agentIds.length) return;
  const targets = new Set(agentIds);
  const removed: ActiveWorkingTurnRecord[] = [];
  for (const [turnId, turn] of activeWorkingTurns.entries()) {
    if (targets.has(turn.botId)) {
      activeWorkingTurns.delete(turnId);
      removed.push(turn);
    }
  }
  for (const turn of removed) {
    await broadcastChannel(
      {
        type: 'agent.idle',
        payload: {
          turnId: turn.turnId,
          channelId: turn.channelId,
          threadId: turn.threadId,
          botId: turn.botId,
        },
      },
      turn.channelId,
    );
    await settleTurnReaction({
      triggerMessageId: turn.triggerMessageId,
      channel: turn.channelId,
      botId: turn.botId,
      status: 'disconnected',
      useAsyncPush: true,
    });
  }
}

async function applyActiveTurnProgress(turn: ActiveWorkingTurnRecord, rawProgress: unknown) {
  const normalized = normalizeProgressSnapshot(rawProgress);
  if (!normalized) return null;
  turn.progress = normalized;
  turn.phase = 'working';
  const payload = toPublicWorkingTurn(turn);
  await broadcastChannel({ type: 'agent.working', payload }, turn.channelId);
  return payload;
}

async function completeActiveWorkingTurn(
  turn: ActiveWorkingTurnRecord,
  { content, status, adapterMeta, attachments }: BotTurnCompletion,
  options?: { requireChannelMembership: boolean },
) {
  if (options?.requireChannelMembership && !(await isBotChannelMember(turn.channelId, turn.botId))) {
    return { forbidden: true as const };
  }
  const trimmed = content.trim();
  const silent = status === 'completed' && !trimmed && !attachments?.length;
  const progress = finalizeProgressSnapshot(turn.progress, status === 'completed' ? 'completed' : 'failed');
  const finishedAt = Date.now();
  const result = await db.transaction(async tx => {
    // Claim the exact routing record once. Keep a tombstone only for silent turns,
    // whose completion has no visible message to identify subsequent retries.
    const [claimed] = await tx.update(asyncAgentTurns).set({ settledSilently: true }).where(and(
      eq(asyncAgentTurns.id, turn.turnId),
      eq(asyncAgentTurns.settledSilently, false),
      options?.requireChannelMembership ? sql`exists (
        select 1 from ${channelMembers} where ${channelMembers.channelId} = ${turn.channelId}
          and ${channelMembers.agentId} = ${turn.botId}
      )` : undefined,
    )).returning({ id: asyncAgentTurns.id });
    if (!claimed) return { settled: false };
    if (silent) return { settled: true };
    const [inserted] = await tx
      .insert(messages)
      .values({
        id: turn.turnId,
        channelId: turn.channelId,
        threadId: turn.threadId,
        agentRequestId: turn.agentRequestId,
        senderAgentId: turn.botId,
        content: trimmed || (status === 'completed' ? '' : `Agent turn ${status}`),
        adapterMeta: mergeAgentMentionHop(adapterMeta, turn.initialAdapterMeta, turn.nextHop),
        ...(attachments ? { attachments } : {}),
        updatedAt: new Date(finishedAt),
        card: {
          title: turn.botName || turn.botId,
          status,
          ...(turn.parallel ? { parallel: true } : {}),
          ...(turn.triggerMessageId ? { triggerMessageId: turn.triggerMessageId } : {}),
          startedAt: turn.startedAt,
          finishedAt,
          summary: status === 'completed' ? 'Agent turn completed (gateway)' : trimmed || status,
          ...(progress ? { progress } : {}),
        },
      })
      .onConflictDoNothing({ target: messages.id })
      .returning();
    await tx.delete(asyncAgentTurns).where(eq(asyncAgentTurns.id, turn.turnId));
    return { settled: Boolean(inserted), inserted };
  });
  if (!result.settled) {
    if (options?.requireChannelMembership && !(await isBotChannelMember(turn.channelId, turn.botId))) {
      return { forbidden: true as const };
    }
    const existing = await findBotTurnMessage(turn.turnId);
    if (!existing) return { settled: false as const, message: null };
    const reactions = (await getReactionsForMessages([existing.id])).get(existing.id) || [];
    return { settled: false as const, message: formatMessageRow(existing, 0, reactions) };
  }
  activeWorkingTurns.delete(turn.turnId);
  await gatewayAdapter.removeTurnPermissions(turn.turnId);
  // A merged answer can clear earlier indicators in the same conversation.
  // Those turns can still receive their own completion.
  const clearedTurns: ActiveWorkingTurnRecord[] = [turn];
  for (const [otherId, other] of activeWorkingTurns.entries()) {
    if (
      status === 'completed' &&
      other.threadId === turn.threadId &&
      other.channelId === turn.channelId &&
      other.botId === turn.botId &&
      other.startedAt <= turn.startedAt
    ) {
      activeWorkingTurns.delete(otherId);
      clearedTurns.push(other);
    }
  }
  for (const cleared of clearedTurns) {
    await broadcastChannel(
      {
        type: 'agent.idle',
        payload: {
          turnId: cleared.turnId,
          channelId: cleared.channelId,
          threadId: cleared.threadId,
          botId: cleared.botId,
        },
      },
      cleared.channelId,
    );
    await settleTurnReaction({
      triggerMessageId: cleared.triggerMessageId,
      channel: cleared.channelId,
      botId: cleared.botId,
      status,
      useAsyncPush: true,
    });
  }

  if (!result.inserted) return { settled: true as const, message: null };
  const inserted = result.inserted;
  const message = { ...formatMessageRow(inserted, 0, []), justCompleted: true };
  await broadcastChannel({ type: 'message.created', payload: message }, inserted.channelId);
  if (status === 'completed') {
    queueAgentMentionDispatch(inserted);
  }
  return { settled: true as const, message };
}

const gatewayAdapter = new BotGatewayAdapter({
  onAgentsRegistered: async (agents) => {
    await dispatcher.upsertAgents(agents);
  },
  onPresenceChanged: async () => {
    await broadcastPresenceUpdated();
  },
  onAgentsDisconnected: async (agentIds) => {
    await clearWorkingTurnsForAgents(agentIds);
  },
  onAsksChanged: async () => {
    await broadcastAsksUpdated();
  },
  onTurnProgress: async (botId, messageId, progress) => {
    const activeTurn = activeWorkingTurns.get(messageId);
    if (activeTurn && activeTurn.botId === botId &&
        (!(await gatewayRequiresMembership(activeTurn.channelId)) || await isBotChannelMember(activeTurn.channelId, botId))) {
      await applyActiveTurnProgress(activeTurn, progress);
      return;
    }
    const [row] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .limit(1);
    if (row && row.senderAgentId === botId &&
        (!(await gatewayRequiresMembership(row.channelId)) || await isBotChannelMember(row.channelId, botId))) {
      await applyMessageProgress(row, progress);
    }
  },
  onTurnComplete: async ({ botId, messageId, content, status, adapterMeta }) => {
    if (!MESSAGE_ID_PATTERN.test(messageId)) return;
    const activeTurn = await findAsyncTurn(messageId, true);
    if (activeTurn && activeTurn.botId === botId) {
      await completeActiveWorkingTurn(activeTurn, { content, status: status ?? 'completed', adapterMeta },
        { requireChannelMembership: await gatewayRequiresMembership(activeTurn.channelId) });
      return;
    }
    const row = await findBotTurnMessage(messageId);
    if (!row || row.senderAgentId !== botId) return;
    await settleBotTurn(row, { content, status: status ?? 'completed', adapterMeta },
      { requireChannelMembership: await gatewayRequiresMembership(row.channelId) });
  },
});
const dispatcher = new AgentDispatcher({
  db,
  botmux: botmuxAdapter,
  gateway: gatewayAdapter,
  webhook: webhookAdapter,
});

interface WsClientData {
  kind?: 'chat' | 'terminal-proxy' | 'bot-gateway';
  userId?: string;
  organizationId?: string;
  authenticated?: boolean;
  upstreamWsUrl?: string;
  upstreamWs?: WebSocket | null;
  pendingFrames?: Array<string | ArrayBuffer | Uint8Array>;
  connectionId?: string;
  botUserId?: string;
  isServerKey?: boolean;
  boundAgentIds?: Set<string>;
}

const clients = new Set<ServerWebSocket<WsClientData>>();

type ChannelEvent = { type: string; payload: unknown };

async function channelRecipients(channel: ChannelRow) {
  const scoped = [...clients].filter(ws => channel.organizationId
    ? ws.data.organizationId === channel.organizationId
    : !AUTH_REQUIRED || !ws.data.organizationId);
  if (channel.visibility !== 'private' && channel.kind !== 'dm') return scoped;
  const ids = [...new Set(scoped.map(ws => ws.data.userId).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return [];
  const userId = authSchema.user.id;
  const audience = await db.select({ id: userId }).from(authSchema.user)
    .where(and(inArray(userId, ids), sql`EXISTS (
      SELECT 1 FROM ${channels} WHERE ${channels.id} = ${channel.id}
      AND ${channelAccessCondition(userId)}
    )`, AUTH_REQUIRED && channel.organizationId ? sql`EXISTS (
      SELECT 1 FROM ${authSchema.member} WHERE ${authSchema.member.userId} = ${userId}
      AND ${authSchema.member.organizationId} = ${channel.organizationId}
    )` : undefined));
  const admitted = new Set(audience.map(row => row.id));
  return scoped.filter(ws => ws.data.userId && admitted.has(ws.data.userId));
}

function sendChannelEvent(event: ChannelEvent, recipients: ServerWebSocket<WsClientData>[]) {
  const serialized = JSON.stringify(event);
  for (const ws of recipients) if (ws.readyState === WebSocket.OPEN) ws.send(serialized);
}

async function broadcastChannel(event: ChannelEvent, channelOrId: ChannelRow | string) {
  if (!clients.size) return;
  const channel = typeof channelOrId === 'string'
    ? (await db.select().from(channels).where(eq(channels.id, channelOrId)))[0]
    : channelOrId;
  if (channel) sendChannelEvent(event, await channelRecipients(channel));
}

async function getChannelOrgId(channelId: string): Promise<string | null> {
  const [row] = await db
    .select({ organizationId: channels.organizationId })
    .from(channels)
    .where(eq(channels.id, channelId))
    .limit(1);
  return row?.organizationId ?? null;
}

async function listOrgMemberIds(organizationId: string): Promise<Set<string>> {
  const rows = await db
    .select({ userId: authSchema.member.userId })
    .from(authSchema.member)
    .where(eq(authSchema.member.organizationId, organizationId));
  return new Set(rows.map((r) => r.userId));
}

async function isOrgMember(userId: string, organizationId?: string | null): Promise<boolean> {
  if (!organizationId) return true;
  const rows = await db
    .select({ id: authSchema.member.id })
    .from(authSchema.member)
    .where(
      and(
        eq(authSchema.member.organizationId, organizationId),
        eq(authSchema.member.userId, userId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function visibleSessionRecords<T extends { sessionId?: string; larkAppId?: string }>(
  records: T[], organizationId?: string | null, viewerId?: string | null,
): Promise<T[]> {
  if (!records.length || (!organizationId && AUTH_REQUIRED)) return [];
  if (organizationId && (!viewerId || !(await isOrgMember(viewerId, organizationId)))) return [];
  const ids = [...new Set(records.flatMap(row => row.sessionId ? [row.sessionId] : []))];
  const [access, agents] = await Promise.all([
    sessionChannelAccess(db, ids, organizationId, viewerId),
    organizationId ? listOrgMemberIds(organizationId) : null,
  ]);
  return records.filter(row => {
    const bound = row.sessionId ? access.get(row.sessionId) : undefined;
    if (bound !== undefined) return bound;
    return !agents || Boolean(row.larkAppId && agents.has(row.larkAppId));
  });
}

async function listSessionsForOrg(
  organizationId?: string | null, viewerId?: string | null, preloaded?: BotmuxSession[],
) {
  return visibleSessionRecords(preloaded ?? await dispatcher.getSessions(), organizationId, viewerId);
}

async function listAsksForOrg(
  organizationId?: string | null, viewerId?: string | null,
  preloaded?: Awaited<ReturnType<typeof dispatcher.getPendingAsks>>,
) {
  const asks = preloaded ?? await dispatcher.getPendingAsks();
  const ordinary = await visibleSessionRecords(asks.filter(ask => !ask.permissionOwnerId), organizationId, viewerId);
  const permissions = asks.filter(ask => ask.permissionOwnerId && ask.permissionOwnerId === viewerId);
  if (!permissions.length || !viewerId || !organizationId || !await isOrgMember(viewerId, organizationId)) return ordinary;
  const ids = permissions.flatMap(ask => ask.sessionId ? [ask.sessionId] : []);
  const turns = await toolPermissionTurns(db, ids, viewerId, organizationId);
  const active = new Set(turns.map(turn => turn.messageId));
  return [...ordinary, ...permissions.filter(ask => ask.sessionId && active.has(ask.sessionId))];
}

async function canReadTerminalSession(sessionId: string, organizationId?: string | null, viewerId?: string | null) {
  const live = (await dispatcher.getSessions()).find(session => session.sessionId === sessionId);
  return (await visibleSessionRecords([live ?? { sessionId }], organizationId, viewerId)).length > 0;
}

function getConnectedOrgScopes(): Set<string | null> {
  const scopes = new Set<string | null>();
  for (const ws of clients) {
    scopes.add(ws.data.organizationId ?? null);
  }
  return scopes;
}

async function broadcastPresenceUpdated(
  targetOrgId?: string | null,
  preloadedParticipants?: Awaited<ReturnType<typeof listParticipants>>,
) {
  if (!clients.size) return;
  const scopes = targetOrgId === undefined ? getConnectedOrgScopes() : [targetOrgId];
  for (const orgId of scopes) {
    const targetClients = [...clients].filter(
      (ws) => (ws.data.organizationId ?? null) === orgId && ws.readyState === WebSocket.OPEN,
    );
    if (targetClients.length === 0) continue;
    const participants =
      targetOrgId !== undefined && orgId === targetOrgId && preloadedParticipants
        ? preloadedParticipants
        : await listParticipants(orgId);
    const memberIds = orgId ? new Set(participants.map(person => person.id)) : null;
    const payload = JSON.stringify({ type: 'presence.updated', payload: { participants } });
    for (const ws of targetClients) {
      if (memberIds && (!ws.data.userId || !memberIds.has(ws.data.userId))) continue;
      ws.send(payload);
    }
  }
}

async function broadcastViewerUpdates(
  load: (organizationId?: string, viewerId?: string) => Promise<{ type: string; payload: unknown }>,
) {
  const perViewer = new Map<string, Promise<string>>();
  await Promise.all(Array.from(clients, async ws => {
    const { organizationId, userId } = ws.data;
    const key = JSON.stringify([organizationId, userId]);
    let payload = perViewer.get(key);
    if (!payload) {
      payload = load(organizationId, userId ?? (AUTH_REQUIRED ? undefined : 'u-owner')).then(event => JSON.stringify(event));
      perViewer.set(key, payload);
    }
    ws.send(await payload);
  }));
}

async function broadcastSessionsUpdated(preloaded?: BotmuxSession[]) {
  if (!clients.size) return;
  const all = preloaded ?? await dispatcher.getSessions();
  await broadcastViewerUpdates(async (orgId, userId) => ({
    type: 'sessions.updated', payload: { sessions: await listSessionsForOrg(orgId, userId, all) },
  }));
}

async function broadcastAsksUpdated(preloaded?: Awaited<ReturnType<typeof dispatcher.getPendingAsks>>) {
  if (!clients.size) return;
  const all = preloaded ?? await dispatcher.getPendingAsks();
  await broadcastViewerUpdates(async (orgId, userId) => ({
    type: 'asks.updated', payload: { asks: await listAsksForOrg(orgId, userId, all) },
  }));
}

async function syncBotmuxAndSeedDefaults() {
  const { owner } = await dispatcher.syncBotmuxAgents();
  if (AUTH_REQUIRED) return;

  const ownerName = owner?.ok && owner.name ? owner.name : 'Owner';
  const ownerAvatar = owner?.ok ? owner.avatarUrl ?? null : null;

  await db
    .insert(authSchema.user)
    .values({
      id: 'u-owner',
      name: ownerName,
      email: 'owner@local.bubai',
      emailVerified: true,
      image: ownerAvatar,
      kind: 'HUMAN',
    })
    .onConflictDoUpdate({
      target: authSchema.user.id,
      set: { name: ownerName, image: ownerAvatar, updatedAt: new Date() },
    });

  const existingChannels = await db.select().from(channels);
  if (existingChannels.length === 0) {
    await db
      .insert(channels)
      .values([
        {
          name: 'general',
          topic: '团队与 Agent 实时协作频道',
          kind: 'channel',
          createdByUserId: 'u-owner',
        },
        {
          name: 'dev-tasks',
          topic: '研发任务协作（@Agent 直接触发协作会话）',
          kind: 'channel',
          createdByUserId: 'u-owner',
        },
      ])
      .onConflictDoNothing();
  }
}

async function listParticipants(organizationId?: string | null) {
  const [filteredUsers, filteredAgents] = await Promise.all([
    organizationId
      ? db
          .select({ user: authSchema.user, customStatus: profileStatuses })
          .from(authSchema.user)
          .innerJoin(
            authSchema.member,
            and(
              eq(authSchema.member.userId, authSchema.user.id),
              eq(authSchema.member.organizationId, organizationId),
            ),
          )
          .leftJoin(
            profileStatuses,
            and(eq(profileStatuses.userId, authSchema.user.id), gt(profileStatuses.expiresAt, new Date())),
          )
          .where(eq(authSchema.user.kind, 'HUMAN'))
          .orderBy(asc(authSchema.user.createdAt))
      : db
          .select({ user: authSchema.user, customStatus: profileStatuses })
          .from(authSchema.user)
          .leftJoin(
            profileStatuses,
            and(eq(profileStatuses.userId, authSchema.user.id), gt(profileStatuses.expiresAt, new Date())),
          )
          .where(eq(authSchema.user.kind, 'HUMAN'))
          .orderBy(asc(authSchema.user.createdAt)),
    dispatcher.listAgents(organizationId),
  ]);

  const onlineUserIds = new Set<string>();
  for (const ws of clients) {
    if (organizationId && ws.data.organizationId !== organizationId) continue;
    if (ws.data.userId) onlineUserIds.add(ws.data.userId);
  }

  const humans = filteredUsers.map(({ user: u, customStatus }) => ({
    customStatus: organizationId && customStatus ? {
      text: customStatus.text, emoji: customStatus.emoji, expiresAt: customStatus.expiresAt.getTime(),
    } : undefined,
    id: u.id,
    name: resolveDisplayName(u.name, u.email),
    role: 'human' as const,
    avatarUrl: u.image || undefined,
    status: onlineUserIds.has(u.id) ? ('online' as const) : ('offline' as const),
    createdAt: u.createdAt ? u.createdAt.getTime() : undefined,
  }));

  const agents = filteredAgents.map((a) => ({
    id: a.id,
    name: a.name,
    role: 'agent' as const,
    avatarUrl: a.avatarUrl || undefined,
    description: a.description || undefined,
    archived: a.archived,
    workingDir: a.workingDir || undefined,
    status: a.online ? ('online' as const) : ('offline' as const),
    cliId: a.cliId || undefined,
    adapterType: a.adapterType,
    capabilities: a.capabilities,
    createdAt: a.createdAt ?? undefined,
  }));

  return [...humans, ...agents];
}

async function buildAgentDetail(
  agentId: string,
  viewerUserId?: string,
  organizationId?: string | null,
) {
  if (organizationId && !(await isOrgMember(agentId, organizationId))) {
    return null;
  }
  const [resolvedAgent, memberRows, bindingRows, allChannels, allSessions, allAsks] =
    await Promise.all([
      dispatcher.getAgent(agentId),
      db.select().from(channelMembers).where(eq(channelMembers.agentId, agentId)),
      db.select().from(botmuxBindings).where(eq(botmuxBindings.botId, agentId)),
      db.select().from(channels).where(channelAccessCondition(viewerUserId)).orderBy(asc(channels.createdAt)),
      listSessionsForOrg(organizationId, viewerUserId),
      listAsksForOrg(organizationId, viewerUserId),
    ]);

  if (!resolvedAgent) return null;

  const visibleChannels = allChannels.filter(
    (ch) =>
      channelBelongsToOrg(ch, organizationId),
  );
  const visibleChannelMap = new Map(visibleChannels.map((c) => [c.id, c]));
  const visibleChannelIds = visibleChannels.map((c) => c.id);

  const recentMsgRows =
    visibleChannelIds.length > 0
      ? await db
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.senderAgentId, agentId),
              inArray(messages.channelId, visibleChannelIds),
              isNull(messages.deletedAt)
            )
          )
          .orderBy(desc(messages.createdAt))
          .limit(8)
      : [];

  const visibleBindings = bindingRows.filter((b) => visibleChannelMap.has(b.channelId));
  const bindingByChannel = new Map(visibleBindings.map((b) => [b.channelId, b]));
  const bindingBySession = new Map(visibleBindings.map((b) => [b.sessionId, b]));

  const joinedChannels = memberRows
    .map((m) => {
      const ch = visibleChannelMap.get(m.channelId);
      if (!ch || ch.kind === 'dm') return null;
      const binding = bindingByChannel.get(ch.id);
      return {
        channelId: ch.id,
        name: ch.soloTitle || ch.name,
        topic: ch.topic,
        kind: ch.kind as 'channel' | 'dm',
        autoReply: m.autoReply,
        sessionId: binding?.sessionId,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const boundSessionIds = new Set(visibleBindings.map((b) => b.sessionId));
  const bindingAccess = await sessionChannelAccess(db, [...boundSessionIds], organizationId, viewerUserId);
  const agentSessions = allSessions
    .filter(
      (s) =>
        s.larkAppId === agentId || boundSessionIds.has(s.sessionId)
    )
    .map((s) => {
      const binding = bindingBySession.get(s.sessionId);
      const ch = binding ? visibleChannelMap.get(binding.channelId) : undefined;
      return {
        ...s,
        state: s.state || s.status,
        channelId: ch?.id,
        channelName: ch?.soloTitle || ch?.name,
        channelKind: ch?.kind,
      };
    });

  // Include bound sessions that might not be in live allSessions yet (e.g. closed/offline)
  const seenSessionIds = new Set(agentSessions.map((s) => s.sessionId));
  for (const b of visibleBindings) {
    if (!seenSessionIds.has(b.sessionId) && bindingAccess.get(b.sessionId)) {
      const ch = visibleChannelMap.get(b.channelId);
      agentSessions.push({
        sessionId: b.sessionId,
        larkAppId: agentId,
        botName: resolvedAgent.defaultName,
        cliId: resolvedAgent.cliId || undefined,
        state: 'offline',
        title: ch ? `#${ch.soloTitle || ch.name}` : b.sessionId,
        channelId: ch?.id,
        channelName: ch?.soloTitle || ch?.name,
        channelKind: ch?.kind,
      });
    }
  }

  const pendingAsks = allAsks.filter((a) => a.larkAppId === agentId);

  const recentMessages = recentMsgRows.map((m) => {
    const ch = visibleChannelMap.get(m.channelId);
    return {
      id: m.id,
      channelId: m.channelId,
      channelName: ch?.soloTitle || ch?.name || m.channelId,
      channelKind: ch?.kind || 'channel',
      content: m.content,
      botmuxSessionId: m.botmuxSessionId || undefined,
      createdAt: m.createdAt.getTime(),
    };
  });

  return {
    id: agentId,
    name: resolvedAgent.name,
    botName: resolvedAgent.defaultName,
    cliId: resolvedAgent.cliId || 'agent',
    adapterType: resolvedAgent.adapterType,
    capabilities: resolvedAgent.capabilities,
    webhookUrl: resolvedAgent.webhookUrl,
    status: resolvedAgent.online ? ('online' as const) : ('offline' as const),
    workingDir: resolvedAgent.workingDir,
    description: resolvedAgent.description ?? '',
    systemPrompt: resolvedAgent.systemPrompt ?? '',
    avatarUrl: resolvedAgent.avatarUrl ?? '',
    archived: resolvedAgent.archived,
    updatedAt: resolvedAgent.updatedAt,
    channels: joinedChannels,
    sessions: agentSessions,
    pendingAsks,
    recentMessages,
  };
}

type ChannelRow = typeof channels.$inferSelect;

async function canReadChannel(channel: ChannelRow, userId?: string | null) {
  if (channel.kind !== 'dm' && channel.visibility !== 'private') return true;
  if (!userId) return false;
  const [row] = await db.select({ id: channels.id }).from(channels)
    .where(and(eq(channels.id, channel.id), channelAccessCondition(userId)));
  return Boolean(row) && (!AUTH_REQUIRED || await isOrgMember(userId, channel.organizationId));
}

function channelBelongsToOrg(
  channel: { organizationId: string | null },
  organizationId?: string | null,
): boolean {
  if (AUTH_REQUIRED) return channel.organizationId === (organizationId ?? null);
  if (!organizationId) return true;
  return !channel.organizationId || channel.organizationId === organizationId;
}

// Check the current membership as well as the active organization in the session.
// A removed member can still present a session whose active organization is stale.
async function hasWorkspaceAccess(userId: string, organizationId: string | null) {
  return organizationId ? isOrgMember(userId, organizationId) : !AUTH_REQUIRED;
}

async function channelForHistory(
  channelId: string | undefined,
  userId: string,
  organizationId: string | null,
  directoryPreview = false,
  preloadedChannel?: ChannelRow | null,
) {
  if (!channelId || !MESSAGE_ID_PATTERN.test(channelId) || (AUTH_REQUIRED && !organizationId)) return null;
  let row: { channel: ChannelRow; read: typeof channelReads.$inferSelect | null } | undefined;
  if (preloadedChannel && preloadedChannel.id === channelId) {
    if (!channelBelongsToOrg(preloadedChannel, organizationId)) return null;
    const [readRows, orgOk] = await Promise.all([
      db
        .select()
        .from(channelReads)
        .where(and(eq(channelReads.channelId, channelId), eq(channelReads.userId, userId)))
        .limit(1),
      organizationId ? isOrgMember(userId, organizationId) : Promise.resolve(true),
    ]);
    if (!orgOk) return null;
    row = { channel: preloadedChannel, read: readRows[0] ?? null };
  } else {
    [row] = await db.select({ channel: channels, read: channelReads }).from(channels)
      .leftJoin(channelReads, and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)))
      .where(and(eq(channels.id, channelId), channelAccessCondition(userId), organizationId ? sql`EXISTS (
        SELECT 1 FROM ${authSchema.member} WHERE ${authSchema.member.organizationId} = ${organizationId}
          AND ${authSchema.member.userId} = ${userId}
      )` : undefined));
    if (!row || !channelBelongsToOrg(row.channel, organizationId)) return null;
  }
  const openPreview = directoryPreview && row.channel.kind === 'channel' && row.channel.visibility !== 'private';
  if (row.read?.hidden && !openPreview) return null;
  if (openPreview && row.channel.archived && row.channel.createdByUserId !== userId) {
    const [member] = await db.select({ id: channelMembers.id }).from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)));
    if (!member) return null;
  }
  return row;
}

function channelInfo(ch: ChannelRow) {
  return {
    id: ch.id,
    name: ch.soloTitle || ch.name,
    topic: ch.topic,
    kind: ch.kind as 'channel' | 'dm',
    visibility: ch.visibility as 'public' | 'private',
    ttlSeconds: ch.ttlSeconds ?? undefined,
    expiresAt: ch.expiresAt?.getTime(),
    replyMode: parseReplyMode(ch.replyMode, DEFAULT_REPLY_MODE),
    archived: ch.archived,
    createdByUserId: ch.createdByUserId || undefined,
    dmKey: ch.dmKey || undefined,
    organizationId: ch.organizationId || undefined,
    soloAgentId: ch.soloAgentId || undefined,
    soloWorkspaceId: ch.soloWorkspaceId || undefined,
    createdAt: ch.createdAt.getTime(),
  };
}

function channelMetadata(ch: ChannelRow, read?: typeof channelReads.$inferSelect | null) {
  return {
    ...channelInfo(ch),
    lastReadAt: read?.lastReadAt.getTime(),
    muted: Boolean(read?.muted),
    markedUnread: Boolean(read?.markedUnread),
    starred: Boolean(read?.starred),
    pinned: Boolean(read?.pinned),
    groupId: read?.groupId || undefined,
  };
}

async function ensureOrgDefaultChannel(organizationId: string, createdByUserId: string) {
  const existing = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.organizationId, organizationId))
    .limit(1);
  if (existing.length > 0) return;
  await db
    .insert(channels)
    .values({
      name: 'general',
      topic: '团队与 Agent 实时协作频道',
      kind: 'channel',
      organizationId,
      createdByUserId,
    })
    .onConflictDoNothing();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function messageMentionsUser(content: string, userName?: string): boolean {
  if (!content) return false;
  if (/(?:^|[\s([{"'，。！？、])@(?:all|channel|here)(?=$|[\s)\]}"'，。！？、:：,.;!?])/i.test(content)) {
    return true;
  }
  const cleanName = userName?.trim();
  if (!cleanName) return false;
  const pattern = new RegExp(
    `(?:^|[\\s([{"'，。！？、])@${escapeRegExp(cleanName)}(?=$|[\\s)\\]}"'，。！？、:：,.;!?])`,
    'i'
  );
  return pattern.test(content);
}

function buildMentionSqlRegex(userName?: string): string {
  const cleanName = userName?.trim();
  const target = cleanName ? `(?:all|channel|here|${escapeRegExp(cleanName)})` : '(?:all|channel|here)';
  return `(?:^|[\\s(\\[{"'，。！？、])@${target}(?:$|[\\s)\\]}"'，。！？、:：,.;!?])`;
}

type ChannelUnreadSummary = {
  rawUnread: number;
  firstUnreadMessageId?: string;
  mentionCount: number;
  threadUnreadCount: number;
};

async function batchChannelUnreadCounts(
  channelIds: string[],
  userId: string,
  displayName: string | undefined,
): Promise<Map<string, ChannelUnreadSummary>> {
  const result = new Map<string, ChannelUnreadSummary>();
  if (channelIds.length === 0) return result;
  const mentionRegex = buildMentionSqlRegex(displayName);
  const unreadBaseCondition = and(
    inArray(messages.channelId, channelIds),
    isNull(messages.deletedAt),
    sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
  );
  const [unreadRootAgg, unreadReplyAgg] = await Promise.all([
    db
      .select({
        channelId: messages.channelId,
        rawUnread: sql<number>`count(*)::int`,
        firstUnreadMessageId: sql<string>`(array_agg(${messages.id} ORDER BY ${messages.createdAt} ASC, ${messages.id} ASC))[1]`,
        mentionCount: sql<number>`count(*) FILTER (WHERE ${messages.content} ~* ${mentionRegex})::int`,
      })
      .from(messages)
      .where(and(unreadBaseCondition, isNull(messages.threadId), unreadRootCondition(userId)))
      .groupBy(messages.channelId),
    db
      .select({
        channelId: messages.channelId,
        threadUnreadCount: sql<number>`count(*)::int`,
        mentionCount: sql<number>`count(*) FILTER (WHERE ${messages.content} ~* ${mentionRegex})::int`,
      })
      .from(messages)
      .leftJoin(
        threadReads,
        and(eq(threadReads.rootMessageId, messages.threadId), eq(threadReads.userId, userId)),
      )
      .leftJoin(
        channelReads,
        and(eq(channelReads.channelId, messages.channelId), eq(channelReads.userId, userId)),
      )
      .where(
        and(
          unreadBaseCondition,
          isNotNull(messages.threadId),
          sql`${messageActivityAt} > COALESCE(${threadReads.lastReadAt}, ${channelReads.lastReadAt}, '-infinity'::timestamptz)`,
        ),
      )
      .groupBy(messages.channelId),
  ]);
  const getBucket = (channelId: string) => {
    let bucket = result.get(channelId);
    if (!bucket) {
      bucket = { rawUnread: 0, mentionCount: 0, threadUnreadCount: 0 };
      result.set(channelId, bucket);
    }
    return bucket;
  };
  for (const row of unreadRootAgg) {
    const bucket = getBucket(row.channelId);
    bucket.rawUnread = row.rawUnread;
    bucket.firstUnreadMessageId = row.firstUnreadMessageId;
    bucket.mentionCount += row.mentionCount;
  }
  for (const row of unreadReplyAgg) {
    const bucket = getBucket(row.channelId);
    bucket.threadUnreadCount = row.threadUnreadCount;
    bucket.mentionCount += row.mentionCount;
  }
  return result;
}

async function channelUnreadCounts(channelId: string, userId: string, displayName: string | undefined) {
  const map = await batchChannelUnreadCounts([channelId], userId, displayName);
  return map.get(channelId) ?? { rawUnread: 0, firstUnreadMessageId: undefined, mentionCount: 0, threadUnreadCount: 0 };
}

async function listChannelsWithUnread(userId: string, organizationId?: string | null) {
  const [channelRows, readRows, userRows] = await Promise.all([
    db.select().from(channels).where(channelAccessCondition(userId)).orderBy(asc(channels.createdAt)),
    db.select().from(channelReads).where(eq(channelReads.userId, userId)),
    db
      .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
      .from(authSchema.user)
      .where(eq(authSchema.user.id, userId)),
  ]);
  const currentUserName = userRows[0]
    ? resolveDisplayName(userRows[0].name, userRows[0].email)
    : undefined;
  const readMap = new Map(readRows.map((r) => [r.channelId, r]));

  const visibleChannels = channelRows.filter((ch) => {
    if (!channelBelongsToOrg(ch, organizationId)) return false;
    const readRow = readMap.get(ch.id);
    if (readRow?.hidden) return false;
    return true;
  });

  if (visibleChannels.length === 0) return [];

  const visibleIds = visibleChannels.map((ch) => ch.id);
  const [memberRows, activityRows, unreadByChannel] = await Promise.all([
    db.select().from(channelMembers).where(inArray(channelMembers.channelId, visibleIds)),
    db
      .select({
        channelId: messages.channelId,
        lastMessageAt: sql<number>`(extract(epoch from max(${messages.createdAt})) * 1000)::bigint`.mapWith(Number),
      })
      .from(messages)
      .where(and(inArray(messages.channelId, visibleIds), isNull(messages.deletedAt)))
      .groupBy(messages.channelId),
    batchChannelUnreadCounts(visibleIds, userId, currentUserName),
  ]);

  const memberIdsByChannel = new Map<string, Set<string>>();
  for (const row of memberRows) {
    let set = memberIdsByChannel.get(row.channelId);
    if (!set) {
      set = new Set<string>();
      memberIdsByChannel.set(row.channelId, set);
    }
    if (row.userId) set.add(row.userId);
    if (row.agentId) set.add(row.agentId);
  }
  const lastMessageByChannel = new Map(activityRows.map((row) => [row.channelId, row.lastMessageAt]));

  return visibleChannels.map((ch) => {
    const readRow = readMap.get(ch.id);
    const counts = unreadByChannel.get(ch.id);
    const rawUnread = counts?.rawUnread ?? 0;
    const markedUnread = Boolean(readRow?.markedUnread);
    const memberIds = new Set(memberIdsByChannel.get(ch.id) ?? []);
    if (ch.createdByUserId) memberIds.add(ch.createdByUserId);
    return {
      ...channelMetadata(ch, readRow),
      lastMessageAt: lastMessageByChannel.get(ch.id) ?? null,
      memberIds: Array.from(memberIds),
      unreadCount: markedUnread ? Math.max(1, rawUnread) : rawUnread,
      firstUnreadMessageId: counts?.firstUnreadMessageId,
      threadUnreadCount: counts?.threadUnreadCount ?? 0,
      mentionCount: counts?.mentionCount ?? 0,
    };
  });
}

interface ReactionGroup {
  emoji: string;
  userIds: string[];
}

async function getReactionsForMessages(messageIds: string[]): Promise<Map<string, ReactionGroup[]>> {
  const map = new Map<string, ReactionGroup[]>();
  if (messageIds.length === 0) return map;

  const rows = await db
    .select()
    .from(messageReactions)
    .where(inArray(messageReactions.messageId, messageIds))
    .orderBy(asc(messageReactions.createdAt));

  for (const r of rows) {
    let groups = map.get(r.messageId);
    if (!groups) {
      groups = [];
      map.set(r.messageId, groups);
    }
    let g = groups.find((x) => x.emoji === r.emoji);
    if (!g) {
      g = { emoji: r.emoji, userIds: [] };
      groups.push(g);
    }
    g.userIds.push(r.userId);
  }
  return map;
}

async function listPinnedMessages(channelId: string) {
  const pinRows = await db
    .select()
    .from(messagePins)
    .where(eq(messagePins.channelId, channelId))
    .orderBy(desc(messagePins.pinnedAt));
  if (pinRows.length === 0) return [];

  const msgRows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.channelId, channelId),
        inArray(
          messages.id,
          pinRows.map((p) => p.messageId)
        ),
        isNull(messages.deletedAt)
      )
    );
  const msgMap = new Map(msgRows.map((m) => [m.id, m]));
  return pinRows
    .map((p) => {
      const m = msgMap.get(p.messageId);
      if (!m) return null;
      return {
        ...formatMessageRow(m, 0, [], true),
        pinnedByUserId: p.pinnedByUserId,
        pinnedAt: p.pinnedAt.getTime(),
      };
    })
    .filter(Boolean);
}

type MessageDisplayRow = Omit<typeof messages.$inferSelect, 'agentRequestId'>;

function extractStoredMentions(
  adapterMeta: Record<string, unknown> | null | undefined,
): Array<{ id: string; role?: 'agent' | 'human'; name?: string }> | undefined {
  const raw = adapterMeta?.mentions;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<{ id: string; role?: 'agent' | 'human'; name?: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    const role = rec.role === 'agent' || rec.role === 'human' ? rec.role : undefined;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
    out.push({ id, ...(role ? { role } : {}), ...(name ? { name } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function formatMessageRow(
  m: MessageDisplayRow,
  replyCount = 0,
  reactions: ReactionGroup[] = [],
  pinned = false
) {
  let { content, card } = m;
  if (m.senderAgentId && card?.status === 'failed') {
    content = formatLegacyBotmuxTurnFailure(content);
    if (card.summary !== undefined) {
      const summary = card.summary === m.content ? content : formatLegacyBotmuxTurnFailure(card.summary);
      if (summary !== card.summary) card = { ...card, summary };
    }
  }
  const mentions = extractStoredMentions(m.adapterMeta as Record<string, unknown> | null | undefined);

  return {
    id: m.id,
    channelId: m.channelId,
    threadId: m.threadId || undefined,
    replyToId: m.replyToId || undefined,
    senderId: m.senderAgentId || m.senderUserId || 'u-owner',
    senderRole: m.senderAgentId ? ('agent' as const) : ('human' as const),
    content,
    ...(mentions ? { mentions } : {}),
    card: card || undefined,
    attachments: m.attachments || undefined,
    botmuxSessionId: m.botmuxSessionId || undefined,
    adapterMeta: m.adapterMeta || undefined,
    replyCount,
    reactions,
    pinned,
    createdAt: m.createdAt.getTime(),
    updatedAt: m.updatedAt?.getTime(),
  };
}

const REPLY_PREVIEW_MAX_CONTENT_CHARS = 280;

function slimPreviewCard(card: MessageCardData | null | undefined): MessageCardData | undefined {
  if (!card) return undefined;
  return {
    ...card,
    ...(card.progress
      ? {
          progress: {
            activeLabel: card.progress.activeLabel,
            toolCount: card.progress.toolCount,
            steps: [],
            updatedAt: card.progress.updatedAt,
          },
        }
      : {}),
  };
}

function formatReplyPreviewRow(m: Omit<MessageDisplayRow, 'adapterMeta'>) {
  const formatted = formatMessageRow({ ...m, adapterMeta: null }, 0, [], false);
  const content =
    formatted.content.length > REPLY_PREVIEW_MAX_CONTENT_CHARS
      ? `${formatted.content.slice(0, REPLY_PREVIEW_MAX_CONTENT_CHARS)}…`
      : formatted.content;
  return {
    ...formatted,
    content,
    card: slimPreviewCard(formatted.card),
  };
}

async function formatMessagesWithReplyPreviews(
  channelId: string,
  roots: (typeof messages.$inferSelect)[],
  userId?: string
) {
  if (roots.length === 0) return [];

  const rootIds = roots.map((root) => root.id);
  const threadCounts = db
    .select({ threadId: messages.threadId, replyCount: sql<number>`count(*)::int`.as('reply_count') })
    .from(messages)
    .where(
      and(eq(messages.channelId, channelId), inArray(messages.threadId, rootIds), isNull(messages.deletedAt))
    )
    .groupBy(messages.threadId)
    .as('threadCounts');

  const latestReplies = db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      threadId: messages.threadId,
      replyToId: messages.replyToId,
      senderUserId: messages.senderUserId,
      senderAgentId: messages.senderAgentId,
      content: sql<string>`left(${messages.content}, ${REPLY_PREVIEW_MAX_CONTENT_CHARS + 1})`.as('content'),
      card: sql<MessageCardData | null>`CASE WHEN ${messages.card} ? 'progress' AND jsonb_typeof(${messages.card}->'progress') = 'object' THEN jsonb_set(${messages.card}, '{progress,steps}', '[]'::jsonb, true) ELSE ${messages.card} END`.as('card'),
      attachments: messages.attachments,
      botmuxSessionId: messages.botmuxSessionId,
      createdAt: messages.createdAt,
      updatedAt: messages.updatedAt,
      deletedAt: messages.deletedAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.channelId, channelId),
        eq(messages.threadId, threadCounts.threadId),
        isNull(messages.deletedAt)
      )
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(THREAD_REPLY_PREVIEW_LIMIT)
    .as('latestReplies');

  const effectiveActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed' AND ${messages.updatedAt} IS NOT NULL THEN ${messages.updatedAt} ELSE ${messages.createdAt} END`;

  const [replyRows, reactionMap, pinRows, unreadReplyRows] = await Promise.all([
    db
      .select()
      .from(threadCounts)
      .innerJoinLateral(latestReplies, sql`true`)
      .orderBy(asc(latestReplies.createdAt), asc(latestReplies.id)),
    getReactionsForMessages(rootIds),
    db
      .select({ messageId: messagePins.messageId })
      .from(messagePins)
      .where(and(eq(messagePins.channelId, channelId), inArray(messagePins.messageId, rootIds))),
    userId
      ? db
          .select({
            threadId: messages.threadId,
            unreadCount: sql<number>`count(*)::int`,
            firstUnreadId: sql<string>`(array_agg(${messages.id} ORDER BY ${messages.createdAt} ASC, ${messages.id} ASC))[1]`,
          })
          .from(messages)
          .leftJoin(
            threadReads,
            and(eq(threadReads.rootMessageId, messages.threadId), eq(threadReads.userId, userId))
          )
          .leftJoin(
            channelReads,
            and(eq(channelReads.channelId, messages.channelId), eq(channelReads.userId, userId))
          )
          .where(
            and(
              eq(messages.channelId, channelId),
              inArray(messages.threadId, rootIds),
              isNull(messages.deletedAt),
              sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
              sql`(COALESCE(${threadReads.lastReadAt}, ${channelReads.lastReadAt}) IS NULL OR ${effectiveActivityAt} > COALESCE(${threadReads.lastReadAt}, ${channelReads.lastReadAt}))`
            )
          )
          .groupBy(messages.threadId)
      : Promise.resolve([]),
  ]);

  const pinned = new Set(pinRows.map((pin) => pin.messageId));
  const firstUnread = new Map<string, string>();
  const unreadReplyCounts = new Map<string, number>();
  for (const item of unreadReplyRows) {
    if (!item.threadId) continue;
    unreadReplyCounts.set(item.threadId, item.unreadCount);
    if (item.firstUnreadId) firstUnread.set(item.threadId, item.firstUnreadId);
  }

  const summaries = new Map<
    string,
    { replyCount: number; replyPreviews: ReturnType<typeof formatMessageRow>[] }
  >();

  for (const { threadCounts: thread, latestReplies: reply } of replyRows) {
    if (!thread.threadId) continue;
    let summary = summaries.get(thread.threadId);
    if (!summary) {
      summary = { replyCount: thread.replyCount, replyPreviews: [] };
      summaries.set(thread.threadId, summary);
    }
    summary.replyPreviews.push(formatReplyPreviewRow(reply));
  }

  return roots.map((root) => {
    const summary = summaries.get(root.id);
    const unreadReplyCount = unreadReplyCounts.get(root.id) ?? 0;
    return {
      ...formatMessageRow(root, summary?.replyCount, reactionMap.get(root.id), pinned.has(root.id)),
      replyPreviews: summary?.replyPreviews ?? [],
      ...(unreadReplyCount > 0 ? { unreadReplyCount, firstUnreadReplyId: firstUnread.get(root.id) } : {}),
    };
  });
}

async function applyMessageProgress(
  row: typeof messages.$inferSelect,
  rawProgress: unknown,
): Promise<typeof messages.$inferSelect | null> {
  if (!row.card || row.card.status !== 'running') return null;
  const normalized = normalizeProgressSnapshot(rawProgress);
  if (!normalized) return null;
  if (progressSnapshotEquals(row.card.progress, normalized)) return null;

  const [updated] = await db
    .update(messages)
    .set({
      card: {
        ...row.card,
        progress: normalized,
      },
    })
    .where(and(
      eq(messages.id, row.id),
      isNull(messages.deletedAt),
      sql`${messages.card}->>'status' = 'running'`,
    ))
    .returning();

  if (updated) {
    const reactions = (await getReactionsForMessages([updated.id])).get(updated.id) || [];
    await broadcastChannel({ type: 'message.updated', payload: formatMessageRow(updated, 0, reactions) }, updated.channelId);
    return updated;
  }
  return null;
}

async function dispatchAgentTurnsForMessage(params: {
  channelRow: typeof channels.$inferSelect;
  saved: typeof messages.$inferSelect;
  mentions?: readonly StructuredMention[];
}) {
  const { channelRow, saved, mentions } = params;
  const channelId = channelRow.id;
  const threadId = saved.threadId ?? undefined;
  const trimmed = saved.content.trim();
  const attachments = Array.isArray(saved.attachments) ? saved.attachments : [];
  const hasFiles = attachments.length > 0;
  const senderAgentId = saved.senderAgentId ?? null;

  if (senderAgentId && !trimmed) return;

  let knownAgents = await dispatcher.listAgents();
  if (knownAgents.length === 0 && botmuxAdapter.isEnabled()) {
    await dispatcher.syncBotmuxAgents();
    knownAgents = await dispatcher.listAgents();
  }

  const channelMemberRows = await db
    .select()
    .from(channelMembers)
    .where(eq(channelMembers.channelId, channelId));
  const channelAgentIds = new Set(
    channelMemberRows.map((m) => m.agentId).filter((id): id is string => Boolean(id)),
  );
  const autoReplyBotIds = new Set(
    channelMemberRows
      .filter((m) => m.autoReply)
      .map((m) => m.agentId)
      .filter((id): id is string => Boolean(id)),
  );

  const { targets, nextHop, hopLimitReached } = selectAgentReplyTargets({
    content: trimmed,
    mentions,
    knownAgents,
    channelAgentIds,
    autoReplyBotIds,
    enforceChannelMembership: requiresAgentMembership(channelRow),
    senderAgentId,
    currentHop: getAgentMentionHop(saved.adapterMeta),
    maxAgentMentionHops: MAX_AGENT_MENTION_HOPS,
    findMentionedAgents: (content, agents) => dispatcher.findMentionedAgents(content, agents),
  });

  if (hopLimitReached) {
    console.warn(
      `[Server] Skipped agent-to-agent @mention dispatch in channel ${channelId}: hop limit (${MAX_AGENT_MENTION_HOPS}) reached`,
    );
    return;
  }
  if (targets.length === 0) return;

  const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));
  let senderId: string;
  let senderName: string;
  if (senderAgentId) {
    senderId = senderAgentId;
    senderName = botNameMap.get(senderAgentId) || senderAgentId;
  } else {
    senderId = saved.senderUserId || 'anonymous';
    const [senderUser] = await db
      .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
      .from(authSchema.user)
      .where(eq(authSchema.user.id, senderId));
    senderName = senderUser ? resolveDisplayName(senderUser.name, senderUser.email) : senderId;
  }

  // Build recent conversation history context for agent turns
  const historyWhere = threadId
    ? and(
        eq(messages.channelId, channelId),
        eq(messages.threadId, threadId),
        isNull(messages.deletedAt)
      )
    : and(
        eq(messages.channelId, channelId),
        isNull(messages.threadId),
        isNull(messages.deletedAt)
      );

  const [historyRowsDesc, threadRootRows, allUsers] = await Promise.all([
    db
      .select()
      .from(messages)
      .where(historyWhere)
      .orderBy(desc(messages.createdAt))
      .limit(CONTEXT_HISTORY_LIMIT + 1),
    threadId
      ? db
          .select()
          .from(messages)
          .where(and(eq(messages.id, threadId), eq(messages.channelId, channelId), isNull(messages.deletedAt)))
      : Promise.resolve([]),
    db
      .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
      .from(authSchema.user),
  ]);

  const userNameMap = new Map(
    allUsers.map((u) => [u.id, resolveDisplayName(u.name, u.email)]),
  );

  const bareMention = !hasFiles && saved.senderUserId && targets.some(agent =>
    [agent.name, agent.defaultName, agent.id].some(name => trimmed.toLowerCase() === `@${name.toLowerCase()}`),
  );
  const triggerIndex = historyRowsDesc.findIndex(row => row.id === saved.id);
  const preceding = triggerIndex >= 0 ? historyRowsDesc[triggerIndex + 1] : undefined;
  // A standalone @ can pick up the same author's immediately preceding unanswered request.
  const request = bareMention && preceding?.senderUserId === saved.senderUserId &&
    preceding.createdAt < saved.createdAt ? preceding : saved;
  const inheritedAttachments =
    !hasFiles && request.id !== saved.id && request.attachments?.length
      ? request.attachments
      : [];
  const triggerAttachments = hasFiles ? attachments : inheritedAttachments;
  const attachmentSourceId = inheritedAttachments.length ? request.id : null;
  const attachmentNote = triggerAttachments.length
    ? `\n\n[附件]\n${triggerAttachments.map((a) => `- ${a.name} (${a.mimeType}, http://localhost:${PORT}${a.url})`).join('\n')}`
    : '';

  const [root] = threadRootRows;
  // A channel-level agent card can itself become a thread root. Its trigger is
  // outside the thread; use the saved link even if other requests arrived between them.
  const [origin] = root?.agentRequestId
    ? await db.select().from(messages).where(and(
        eq(messages.id, root.agentRequestId), eq(messages.channelId, channelId), isNull(messages.deletedAt),
      ))
    : [];
  const forkAnchor = origin ?? root;
  const ancestorRowsDesc =
    threadId && forkAnchor && THREAD_ANCESTOR_HISTORY_LIMIT > 0
      ? await db
          .select()
          .from(messages)
          .where(and(
            eq(messages.channelId, channelId),
            isNull(messages.threadId),
            isNull(messages.deletedAt),
            lt(messages.createdAt, forkAnchor.createdAt),
          ))
          .orderBy(desc(messages.createdAt))
          .limit(THREAD_ANCESTOR_HISTORY_LIMIT)
      : [];
  const ancestorRows = ancestorRowsDesc
    .filter((row) => row.id !== saved.id && row.id !== threadId && row.id !== origin?.id)
    .reverse();
  const seenHistoryIds = new Set<string>();
  const rawHistoryRows = [
    ...ancestorRows,
    ...(origin ? [origin] : []),
    ...threadRootRows,
    ...historyRowsDesc
      .filter((row) => row.id !== saved.id && row.id !== threadId && row.id !== origin?.id)
      .slice(0, CONTEXT_HISTORY_LIMIT)
      .reverse(),
  ].filter((row) => {
    if (seenHistoryIds.has(row.id)) return false;
    seenHistoryIds.add(row.id);
    return true;
  });

  const historyMessages: BuzzTurnContext['messages'] = rawHistoryRows
    .map(row => {
      if ((row.id !== origin?.id && row.id !== request.id) || !row.attachments?.length) return row;
      const files = row.attachments.map(a => `- ${a.name} (${a.mimeType}, ${a.url})`);
      return { ...row, content: [row.content, '[附件]', ...files].join('\n').trim() };
    })
    .filter(
      (row) =>
        row.card?.status !== 'running' &&
        row.content.trim().length > 0 &&
        !row.content.startsWith('正在向本地 Botmux') &&
        !row.content.startsWith('已在本地 Botmux 启动会话') &&
        !row.content.startsWith('主会话正忙，正在并行启动')
    )
    .map((row) => ({
      sender: row.senderAgentId
        ? botNameMap.get(row.senderAgentId) || row.senderAgentId
        : userNameMap.get(row.senderUserId || '') || row.senderUserId || 'User',
      role: row.senderAgentId ? ('agent' as const) : ('human' as const),
      content: row.content,
    }));

  const channelReplyMode = parseReplyMode(channelRow.replyMode, DEFAULT_REPLY_MODE);
  const initialAdapterMeta = nextHop > 0 ? { agentMentionHop: nextHop } : null;

  for (const agent of targets) {
    const replyThreadId = resolveReplyThreadId(
      channelReplyMode,
      channelRow.kind,
      threadId,
      saved.id
    );

    const turnStartedAt = Date.now();
    const useAsyncPush =
      process.env.BUBAI_ASYNC_PUSH === '1' && Boolean(agent.capabilities?.includes('async_push'));

    if (useAsyncPush) {
      const turnId = randomUUID();
      const context: AsyncAgentTurnContext = {
        threadId: replyThreadId,
        triggerMessageId: saved.id,
        agentRequestId: replyThreadId ? null : request.id,
        attachmentSourceId,
        botId: agent.id,
        botName: agent.name,
        startedAt: turnStartedAt,
        phase: 'connecting',
        initialAdapterMeta,
        nextHop,
      };
      await db.insert(asyncAgentTurns).values({ id: turnId, channelId, context });
      const workingTurn = { ...context, turnId, channelId };
      activeWorkingTurns.set(turnId, workingTurn);
      await broadcastChannel(
        { type: 'agent.working', payload: toPublicWorkingTurn(workingTurn) },
        channelRow,
      );

      const dispatched = await dispatcher.dispatchTurn({
        agent,
        turnId,
        channel: {
          id: channelId,
          name: channelRow.soloTitle || channelRow.name || channelId,
          kind: channelRow.kind || 'channel',
          topic: channelRow.topic || '',
          replyMode: channelReplyMode,
        },
        ...(threadId ? { threadId } : {}),
        replyThreadId,
        triggerMessage: {
          id: saved.id,
          senderId,
          senderName,
          content: trimmed,
          attachments: triggerAttachments,
        },
        promptWithAttachments: `${trimmed}${attachmentNote}`,
        history: historyMessages,
        outboundApi: {
          endpoint: `${(process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '')}/api/bot/messages`,
          progressEndpoint: `${(process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '')}/api/bot/messages/${turnId}/progress`,
          cliScriptPath: BUZZ_SEND_CLI_PATH,
          botId: agent.id,
          channelId,
          ...(replyThreadId ? { threadId: replyThreadId } : {}),
          placeholderMessageId: turnId,
          asyncPush: true,
        },
        turnStartedAt,
      });

      if (!dispatched.ok) {
        workingTurn.parallel = dispatched.parallel;
        await completeActiveWorkingTurn(workingTurn, {
          content: dispatched.error || 'Agent 派发失败',
          status: 'dispatch_failed',
        });
        continue;
      }

      if (activeWorkingTurns.has(turnId)) {
        workingTurn.phase = 'thinking';
        workingTurn.parallel = dispatched.parallel;
        await broadcastChannel(
          { type: 'agent.working', payload: toPublicWorkingTurn(workingTurn) },
          channelRow,
        );
        await markTurnReactionWorking({
          triggerMessageId: saved.id,
          channel: channelRow,
          botId: agent.id,
          useAsyncPush: true,
        });
      }
      if (dispatched.adapterType === 'botmux') {
        void dispatcher.getSessions().then((sessions) => broadcastSessionsUpdated(sessions));
      }
      continue;
    }

    const [placeholder] = await db
      .insert(messages)
      .values({
        channelId,
        threadId: replyThreadId,
        agentRequestId: replyThreadId ? null : request.id,
        senderAgentId: agent.id,
        content: '',
        adapterMeta: initialAdapterMeta,
        card: {
          title: agent.name,
          status: 'running',
          phase: 'connecting',
          triggerMessageId: saved.id,
          startedAt: turnStartedAt,
        },
      })
      .returning();
    await broadcastChannel(
      { type: 'message.created', payload: formatMessageRow(placeholder) },
      channelRow,
    );

    const dispatched = await dispatcher.dispatchTurn({
      agent,
      turnId: placeholder.id,
      channel: {
        id: channelId,
        name: channelRow.soloTitle || channelRow.name || channelId,
        kind: channelRow.kind || 'channel',
        topic: channelRow.topic || '',
        replyMode: channelReplyMode,
      },
      ...(threadId ? { threadId } : {}),
      replyThreadId,
      triggerMessage: {
        id: saved.id,
        senderId,
        senderName,
        content: trimmed,
        attachments: triggerAttachments,
      },
      promptWithAttachments: `${trimmed}${attachmentNote}`,
      history: historyMessages,
      outboundApi: {
        endpoint: `${(process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '')}/api/bot/messages`,
        progressEndpoint: `${(process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '')}/api/bot/messages/${placeholder.id}/progress`,
        cliScriptPath: BUZZ_SEND_CLI_PATH,
        botId: agent.id,
        channelId,
        ...(replyThreadId ? { threadId: replyThreadId } : {}),
        placeholderMessageId: placeholder.id,
      },
      turnStartedAt,
    });

    if (!dispatched.ok) {
      const errMsg = dispatched.error || 'Agent 派发失败';
      const [failed] = await db
        .update(messages)
        .set({
          content: errMsg,
          card: {
            title: agent.name,
            status: 'dispatch_failed',
            ...(dispatched.parallel ? { parallel: true } : {}),
            triggerMessageId: saved.id,
            startedAt: turnStartedAt,
            finishedAt: Date.now(),
            summary: errMsg,
          },
        })
        .where(and(
          eq(messages.id, placeholder.id),
          isNull(messages.deletedAt),
          sql`${messages.card}->>'status' = 'running'`,
        ))
        .returning();
      if (failed) {
        await broadcastChannel(
          { type: 'message.updated', payload: formatMessageRow(failed) },
          channelRow,
        );
      }
      continue;
    }

    const summary = dispatched.triggerId
      ? `${BOTMUX_TRIGGER_SUMMARY_PREFIX}${dispatched.triggerId}`
      : `adapter: ${dispatched.adapterType}`;

    const [running] = await db
      .update(messages)
      .set({
        botmuxSessionId: dispatched.sessionId || null,
        adapterMeta: mergeAgentMentionHop(dispatched.adapterMeta, placeholder.adapterMeta, nextHop),
        content: '',
        updatedAt: new Date(),
        card: {
          title: agent.name,
          status: 'running',
          phase: 'thinking',
          ...(dispatched.parallel ? { parallel: true } : {}),
          triggerMessageId: saved.id,
          startedAt: turnStartedAt,
          summary,
        },
      })
      .where(and(eq(messages.id, placeholder.id), sql`${messages.card}->>'status' = 'running'`))
      .returning();
    if (running) {
      await broadcastChannel(
        { type: 'message.updated', payload: formatMessageRow(running) },
        channelRow,
      );
      await markTurnReactionWorking({
        triggerMessageId: saved.id,
        channel: channelRow,
        botId: agent.id,
        useAsyncPush: false,
      });
    }

    if (dispatched.adapterType === 'botmux') {
      void dispatcher.getSessions().then((sessions) => broadcastSessionsUpdated(sessions));
    }
  }
}

function queueAgentMentionDispatch(
  saved: typeof messages.$inferSelect,
  preloadedChannel?: typeof channels.$inferSelect,
) {
  if (!saved.senderAgentId || !saved.content.trim()) return;
  void (async () => {
    const channelRow =
      preloadedChannel ??
      (await db.select().from(channels).where(eq(channels.id, saved.channelId)).limit(1))[0];
    if (!channelRow || channelRow.archived) return;
    await dispatchAgentTurnsForMessage({ channelRow, saved });
  })().catch((err) => {
    console.error('[Server] Agent-to-agent @mention dispatch failed:', err);
  });
}

async function reconcileBotmuxTurn(
  row: typeof messages.$inferSelect,
  getSessions: () => Promise<BotmuxSession[]>
) {
  const { botmuxSessionId: sessionId, senderAgentId: botId, channelId, card } = row;
  const triggerId = card?.summary?.slice(BOTMUX_TRIGGER_SUMMARY_PREFIX.length);
  if (!sessionId || !botId || !card || !triggerId) return;

  const age = Date.now() - (row.updatedAt ?? row.createdAt).getTime();
  // A transient lookup error must leave the row eligible for the next poll.
  const result = await botmuxAdapter.pollTriggerResult(sessionId, triggerId).catch(() => undefined);
  const bot = botmuxAdapter.getCachedBots().find((item) => item.larkAppId === botId);
  let latestProgress: AgentProgressSnapshot | undefined = card.progress;

  if (isLocalBotmux) {
    const extracted = await readTurnProgress({
      cliId: bot?.cliId,
      triggerId,
      botId,
      channelId,
      sessionId,
      createdAt: row.createdAt,
    }).catch(() => undefined);
    if (extracted) {
      latestProgress = extracted;
    }
  }

  let content: string | undefined;
  let status: MessageCardData['status'] = 'failed';
  let settled = false;

  if (result?.state === 'completed') {
    const trimmedOutput = result.output?.content?.trim() || '';
    const hasTools = Boolean(latestProgress && (latestProgress.toolCount > 0 || latestProgress.steps.length > 0));
    content = trimmedOutput || (hasTools ? '' : '（任务已完成，无文本输出）');
    status = 'completed';
    settled = true;
  } else if (result?.state === 'interrupted') {
    content = result.output?.content?.trim() || '';
    status = 'interrupted';
    settled = true;
  } else if (result?.state === 'failed') {
    const readsLocalCodex = isLocalBotmux && (bot?.cliId === 'codex' || bot?.cliId === 'codex-app');
    content = await describeBotmuxTurnFailure(result, readsLocalCodex ? {
      triggerId,
      botId,
      channelId,
      placeholderMessageId: row.id,
      createdAt: row.createdAt,
    } : undefined);
    status = 'failed';
    settled = true;
  } else if (result?.state === 'not_found' && age >= BOTMUX_RESULT_GRACE_MS) {
    content = result.error || '未能获取本轮回复';
    status = 'failed';
    settled = true;
  } else if (
    result?.state === 'running' && age >= BOTMUX_RESULT_GRACE_MS && isLocalBotmux &&
    (!bot || bot.cliId === 'antigravity')
  ) {
    // In Botmux's default reply mode, Antigravity can go idle without reporting a final.
    const session = (await getSessions()).find((item) => item.sessionId === sessionId);
    if (isLocalAntigravitySession(session, botId)) {
      const sessionIdle = isIdleLocalAntigravitySession(session, botId);
      const outcome = await readAntigravityTurnOutcome({
        triggerId,
        botId,
        channelId,
        placeholderMessageId: row.id,
        createdAt: row.createdAt,
        requireSealedTurn: !sessionIdle,
      });
      if (outcome?.status === 'completed') {
        content = outcome.content;
        status = 'completed';
        settled = true;
      } else if (sessionIdle && outcome?.status === 'no_reply' && !session.backgroundTaskCount && !session.busySinceAt) {
        content = '会话已返回空闲，本轮未生成回复';
        status = 'failed';
        settled = true;
      }
    }
  }

  if (!settled && BOT_TURN_TIMEOUT_MS !== undefined && Date.now() - row.createdAt.getTime() >= BOT_TURN_TIMEOUT_MS) {
    content = '等待回复超时';
    status = 'timeout';
    settled = true;
  }
  if (!settled) {
    if (latestProgress) {
      await applyMessageProgress(row, latestProgress);
    }
    return;
  }

  const settledProgress = finalizeProgressSnapshot(
    latestProgress,
    status === 'completed' ? 'completed' : 'failed',
  );
  const finishedAt = Date.now();
  const startedAt = card.startedAt ?? row.createdAt.getTime();

  const [updated] = await db
    .update(messages)
    .set({
      content: content ?? '',
      card: {
        title: card.title,
        status,
        ...(card.parallel ? { parallel: true } : {}),
        ...(card.triggerMessageId ? { triggerMessageId: card.triggerMessageId } : {}),
        startedAt,
        finishedAt,
        summary: status === 'completed' ? `Botmux turn completed (${triggerId})` : content || status,
        ...(settledProgress ? { progress: settledProgress } : {}),
      },
    })
    .where(and(
      eq(messages.id, row.id),
      eq(messages.botmuxSessionId, sessionId),
      isNull(messages.deletedAt),
      sql`${messages.card}->>'status' = 'running'`,
      sql`${messages.card}->>'summary' = ${card.summary}`
    ))
    .returning();
  if (updated) {
    const reactions = (await getReactionsForMessages([updated.id])).get(updated.id) || [];
    await broadcastChannel({ type: 'message.updated', payload: formatMessageRow(updated, 0, reactions) }, updated.channelId);
    await settleTurnReaction({
      triggerMessageId: card.triggerMessageId,
      channel: updated.channelId,
      botId,
      status,
      useAsyncPush: false,
    });
    if (status === 'completed') {
      queueAgentMentionDispatch(updated);
    }
    return true;
  }
}

async function pollBotmuxTurns() {
  if (!botmuxAdapter.isEnabled()) return;
  // The placeholder carries the accepted trigger so polling can resume on restart.
  const pending = await db.select().from(messages).where(and(
    isNotNull(messages.senderAgentId),
    isNull(messages.deletedAt),
    sql`${messages.card}->>'status' = 'running'`,
    sql`${messages.card}->>'summary' LIKE ${`${BOTMUX_TRIGGER_SUMMARY_PREFIX}%`}`
  ));
  let sessions: Promise<BotmuxSession[]> | undefined;
  const results = await Promise.allSettled(pending.map((row) =>
    reconcileBotmuxTurn(row, () => (sessions ??= botmuxAdapter.getSessions()))
  ));
  for (const result of results) {
    if (result.status === 'rejected') console.error('[Server] Botmux reply writeback failed:', result.reason);
  }
  if (results.some((result) => result.status === 'fulfilled' && result.value)) {
    await broadcastSessionsUpdated(await (sessions ?? botmuxAdapter.getSessions()));
  }
}

async function expireUntrackedBotTurns() {
  if (BOT_TURN_TIMEOUT_MS === undefined) return;
  const expired = await db.select().from(messages).where(and(
    isNotNull(messages.senderAgentId),
    isNull(messages.deletedAt),
    lt(messages.createdAt, new Date(Date.now() - BOT_TURN_TIMEOUT_MS)),
    sql`${messages.card}->>'status' = 'running'`,
    // Let direct Botmux reconciliation read any available result before expiring its own turns.
    botmuxAdapter.isEnabled() ? sql`(
      ${messages.botmuxSessionId} IS NULL OR
      coalesce(${messages.card}->>'summary', '') NOT LIKE ${`${BOTMUX_TRIGGER_SUMMARY_PREFIX}%`}
    )` : undefined,
  ));
  const results = await Promise.allSettled(expired.map((row) =>
    settleBotTurn(row, { content: '等待回复超时', status: 'timeout' }),
  ));
  for (const result of results) {
    if (result.status === 'rejected') console.error('[Server] Bot turn timeout writeback failed:', result.reason);
  }
}

let botmuxPollRunning = false;
let botmuxPollQueued = false;

async function runBotmuxTurnPoll() {
  if (botmuxPollRunning) {
    botmuxPollQueued = true;
    return;
  }
  botmuxPollRunning = true;
  try {
    do {
      botmuxPollQueued = false;
      await pollBotmuxTurns();
    } while (botmuxPollQueued);
  } catch (err) {
    console.error('[Server] Botmux reply poll failed:', err);
  } finally {
    botmuxPollRunning = false;
  }
}

function scheduleBotmuxResultPoll() {
  setTimeout(() => {
    void Promise.all([
      runBotmuxTurnPoll(),
      expireUntrackedBotTurns().catch((error) => console.error('[Server] Bot turn expiration failed:', error)),
    ]).finally(scheduleBotmuxResultPoll);
  }, BOTMUX_RESULT_POLL_MS);
}

type AppEnv = {
  Variables: {
    authUserId: string | null;
    authOrgId: string | null;
    uploadTurnChannelId: string | undefined;
    resolvedChannel: ChannelRow | null | undefined;
  };
};

const trustedOriginSet = new Set(resolveTrustedOrigins({ port: PORT }));

const app = new Hono<AppEnv>();
if (process.env.BUBAI_DB_METRICS === '1') {
  app.use('/api/*', async (c, next) => {
    const startedAt = performance.now();
    const { queries } = await runWithDbMetrics(async () => {
      await next();
    });
    c.header('X-Bubai-Db-Queries', String(queries));
    c.header('X-Bubai-Duration-Ms', (performance.now() - startedAt).toFixed(1));
  });
}
app.use(
  '*',
  cors({
    origin: (origin) => (origin && trustedOriginSet.has(origin) ? origin : ''),
    credentials: true,
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }),
);

// Compress JSON/text API responses >= 1KB using Bun's native gzip when client supports it.
app.use('/api/*', async (c, next) => {
  await next();
  if (c.req.path.startsWith('/api/uploads/')) return;
  const acceptEncoding = c.req.header('accept-encoding') || '';
  if (!acceptEncoding.includes('gzip')) return;
  const res = c.res;
  if (!res || res.status === 204 || res.status === 304 || res.headers.has('content-encoding')) return;
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json') && !contentType.startsWith('text/')) return;
  const raw = new Uint8Array(await res.arrayBuffer());
  if (raw.byteLength < 1024) {
    c.res = new Response(raw, { status: res.status, statusText: res.statusText, headers: res.headers });
    return;
  }
  const compressed = Bun.gzipSync(raw);
  const headers = new Headers(res.headers);
  headers.set('Content-Encoding', 'gzip');
  headers.set('Content-Length', String(compressed.byteLength));
  headers.append('Vary', 'Accept-Encoding');
  c.res = new Response(compressed, { status: res.status, statusText: res.statusText, headers });
});

// Mount Better Auth endpoints directly (cookie + bearer + OTP + org + device + apiKey)
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));

// Resolve Better Auth session once per /api/* request (excluding public & bot endpoints)
app.use('/api/*', async (c, next) => {
  const pathname = new URL(c.req.url).pathname;
  const isPublic =
    pathname.startsWith('/api/auth/') ||
    pathname === '/api/instance' ||
    pathname.startsWith('/api/bot/');

  if (isPublic) {
    c.set('authUserId', null);
    c.set('authOrgId', null);
    return next();
  }

  const turnId = c.req.header('X-Bubai-Turn');
  if (turnId && (pathname === '/api/uploads' || pathname.startsWith('/api/uploads/'))) {
    if (!MESSAGE_ID_PATTERN.test(turnId)) return c.json({ error: 'Invalid turn' }, 400);
    const bot = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
    if (!bot.ok) return c.json({ error: 'Unauthorized' }, 401);
    const activeTurn = await findAsyncTurn(turnId);
    const turn = activeTurn
      ? {
          channelId: activeTurn.channelId,
          senderAgentId: activeTurn.botId,
          running: true,
          triggerMessageId: activeTurn.triggerMessageId,
          attachmentSourceId: activeTurn.attachmentSourceId ?? activeTurn.agentRequestId,
        }
      : await findBotTurnMessage(turnId).then((row) =>
          row?.senderAgentId
            ? {
                channelId: row.channelId,
                senderAgentId: row.senderAgentId,
                running: row.card?.status === 'running',
                triggerMessageId: row.card?.triggerMessageId ?? null,
                attachmentSourceId: row.agentRequestId ?? null,
              }
            : null,
        );
    if (!turn?.senderAgentId || !turn.running ||
        (bot.method === 'bot-key' && (bot.botUserId !== turn.senderAgentId ||
          !await isBotChannelMember(turn.channelId, turn.senderAgentId)))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const org = await getChannelOrgId(turn.channelId);
    if (c.req.method === 'GET') {
      const sourceId = c.req.header('X-Bubai-Source');
      if (!sourceId || !MESSAGE_ID_PATTERN.test(sourceId)) return c.json({ error: 'Invalid source' }, 400);
      const source = await findBotTurnMessage(sourceId);
      const filename = decodeURIComponent(pathname.slice('/api/uploads/'.length));
      const [upload] = await db.select().from(uploads).where(eq(uploads.storedName, filename)).limit(1);
      const matchesFile = (msg: typeof messages.$inferSelect | undefined) =>
        msg?.channelId === turn.channelId &&
        Boolean(msg.attachments?.some(a => filename === a.id + '-' + a.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120)));
      const inheritedSource =
        !matchesFile(source) &&
        turn.attachmentSourceId &&
        turn.attachmentSourceId !== sourceId &&
        (!turn.triggerMessageId || sourceId === turn.triggerMessageId)
          ? await findBotTurnMessage(turn.attachmentSourceId)
          : undefined;
      if (!upload || upload.organizationId !== (org ?? null) || (!matchesFile(source) && !matchesFile(inheritedSource))) {
        return c.json({ error: 'Forbidden' }, 403);
      }
    }
    c.set('authUserId', null);
    c.set('authOrgId', org ?? null);
    c.set('uploadTurnChannelId', turn.channelId);
    return next();
  }

  const identity = await resolveRequestIdentity({
    auth,
    headers: c.req.raw.headers,
    authRequired: AUTH_REQUIRED,
  });

  if (!identity) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  c.set('authUserId', identity.authenticated ? identity.userId : null);
  c.set('authOrgId', identity.organizationId);
  return next();
});

// Enforce Organization (Community) tenant isolation across all /api/channels/:channelId routes
async function enforceChannelOrgAccess(
  c: {
    get: <K extends keyof AppEnv['Variables']>(key: K) => AppEnv['Variables'][K];
    set: <K extends keyof AppEnv['Variables']>(key: K, value: AppEnv['Variables'][K]) => void;
    req: { param: (name: string) => string; query: (name: string) => string | undefined };
    json: (data: unknown, status?: 403 | 404) => Response;
  },
  next: () => Promise<void>,
) {
  c.set('resolvedChannel', null);
  const orgId = c.get('authOrgId');
  const channelId = c.req.param('channelId');
  if (!channelId || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(channelId)) {
    return next();
  }
  const [ch] = await db.select().from(channels).where(eq(channels.id, channelId));
  if (ch && !channelBelongsToOrg(ch, orgId)) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  if (ch && !(await canReadChannel(ch, getRequestUserId(c, c.req.query('userId'))))) {
    return c.json({ error: 'Channel not found' }, 404);
  }
  c.set('resolvedChannel', ch ?? null);
  return next();
}
app.use('/api/channels/:channelId', enforceChannelOrgAccess);
app.use('/api/channels/:channelId/*', enforceChannelOrgAccess);

function getRequestUserId(
  c: { get: <K extends keyof AppEnv['Variables']>(key: K) => AppEnv['Variables'][K] },
  fallback?: string | null,
): string {
  const authed = c.get('authUserId');
  if (authed) return authed;
  return fallback?.trim() || 'u-owner';
}

app.get('/health', async (c) => {
  const botmuxStatus = await dispatcher.checkBotmuxHealth();
  return c.json({
    status: 'ok',
    botmux: botmuxStatus,
    adapters: {
      botmux: { enabled: botmuxAdapter.isEnabled(), ...botmuxStatus },
      gateway: { connectedAgents: gatewayAdapter.getConnectedAgentIds().length },
    },
  });
});

app.get('/api/instance', async (c) => {
  const authInfo = {
    name: process.env.BUBAI_INSTANCE_NAME || 'Bubai',
    authRequired: AUTH_REQUIRED,
    emailAndPasswordEnabled: passwordAuthEnabled(),
  };
  if (c.req.query('authOnly') === '1') return c.json(authInfo);
  const botmuxStatus = await dispatcher.checkBotmuxHealth();
  return c.json({
    ...authInfo,
    version: '0.1.0',
    publicUrl: process.env.PUBLIC_URL || undefined,
    botmux: {
      connected: botmuxStatus.connected,
      authenticated: botmuxStatus.authenticated,
      detail: botmuxStatus.detail,
    },
    capabilities: {
      terminalProxy: true,
      ws: true,
      botGateway: true,
      webhooks: true,
    },
  });
});

// Permission to display a disk snapshot must be checked against this request's
// current session. Skip sidebar counts, Botmux, participants and seed work here.
app.get('/api/startup', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const organizationId = c.get('authOrgId');
  const row = await channelForHistory(c.req.query('channelId'), userId, organizationId);
  return c.json({ userId, organizationId, channel: row ? channelMetadata(row.channel, row.read) : null });
});

app.route('/api/profile/status', profileStatusRoutes(db, async userId => {
  const memberships = await db.select({ id: authSchema.member.organizationId }).from(authSchema.member)
    .where(eq(authSchema.member.userId, userId));
  const connected = getConnectedOrgScopes();
  await Promise.all(memberships.filter(row => connected.has(row.id)).map(row => broadcastPresenceUpdated(row.id)));
}));

app.route('/api/reminders', reminderRoutes(db, hasWorkspaceAccess));

app.route('/api/solo', soloRoutes(
  db,
  channel => ({ ...channelMetadata(channel), unreadCount: 0 }),
  async (channel, message) => {
    await broadcastChannel({ type: 'channel.created', payload: { ...channelMetadata(channel), unreadCount: 0 } }, channel);
    await broadcastChannel({ type: 'message.created', payload: formatMessageRow(message) }, channel);
    await dispatchAgentTurnsForMessage({ channelRow: channel, saved: message });
  },
));

app.get('/api/bootstrap', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const organizationId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(userId, organizationId))) return c.json({ error: 'Forbidden' }, 403);
  await syncBotmuxAndSeedDefaults();
  const [initialChannelList, participants, sessions, asks, botmuxStatus, groupRows] = await Promise.all([
    listChannelsWithUnread(userId, organizationId),
    listParticipants(organizationId),
    listSessionsForOrg(organizationId, userId),
    listAsksForOrg(organizationId, userId),
    dispatcher.checkBotmuxHealth(),
    db
      .select()
      .from(sidebarGroups)
      .where(eq(sidebarGroups.userId, userId))
      .orderBy(asc(sidebarGroups.createdAt)),
  ]);
  let channelList = initialChannelList;
  if (organizationId && channelList.length === 0) {
    await ensureOrgDefaultChannel(organizationId, userId);
    channelList = await listChannelsWithUnread(userId, organizationId);
  }
  const visibleChannelIds = new Set(channelList.map((ch) => ch.id));
  const visibleWorkingTurns = Array.from(activeWorkingTurns.values())
    .filter((turn) => visibleChannelIds.has(turn.channelId))
    .map(toPublicWorkingTurn);
  return c.json({
    channels: channelList,
    participants,
    sessions,
    asks,
    activeWorkingTurns: visibleWorkingTurns,
    botmuxStatus,
    sidebarGroups: groupRows.map((g) => ({ id: g.id, name: g.name })),
    auth: {
      required: AUTH_REQUIRED,
      authenticated: Boolean(c.get('authUserId')),
      userId,
      organizationId,
    },
  });
});

app.get('/api/channel-directory', async c => {
  c.header('Cache-Control', 'private, no-store');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const orgId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(userId, orgId))) return c.json({ error: 'Forbidden' }, 403);
  const rows = await db.select({
    id: channels.id, name: channels.name, visibility: channels.visibility, archived: channels.archived,
    owner: channels.createdByUserId, user: channelMembers.userId, agent: channelMembers.agentId,
  }).from(channels).leftJoin(channelMembers, eq(channelMembers.channelId, channels.id)).where(and(
    eq(channels.kind, 'channel'), isNull(channels.soloAgentId), channelAccessCondition(userId),
    orgId ? eq(channels.organizationId, orgId) : isNull(channels.organizationId),
  )).orderBy(asc(channels.createdAt), asc(channels.id));
  const directory = new Map<string, { id: string; name: string; visibility: string;
    archived: boolean; members: Set<string> }>();
  for (const row of rows) {
    const entry = directory.get(row.id) ?? { id: row.id, name: row.name, visibility: row.visibility,
      archived: row.archived, members: new Set<string>() };
    if (row.owner) entry.members.add('u:' + row.owner);
    if (row.user) entry.members.add('u:' + row.user);
    if (row.agent) entry.members.add('a:' + row.agent);
    directory.set(row.id, entry);
  }
  const results = Array.from(directory.values()).flatMap(({ members, ...entry }) => {
    const joined = members.has('u:' + userId);
    return (joined || (!entry.archived && entry.visibility === 'public'))
      ? [{ ...entry, joined, memberCount: members.size }] : [];
  });
  return c.json({ channels: results });
});

/** Cursor-paginated root messages with reply previews, reactions, and pin state. */
app.get('/api/channels/:channelId/messages', async (c) => {
  const channelId = c.req.param('channelId');
  const userId = getRequestUserId(c, c.req.query('userId'));
  if (!(await channelForHistory(channelId, userId, c.get('authOrgId'), c.req.query('directoryPreview') === '1', c.get('resolvedChannel')))) {
    return c.json({ error: 'Channel not found' }, 404);
  }
  const beforeRaw = c.req.query('before');
  const beforeId = c.req.query('beforeId');
  const limit = Math.min(Math.max(Number(c.req.query('limit') || 50), 1), 100);

  const conditions = [
    eq(messages.channelId, channelId),
    isNull(messages.threadId),
    isNull(messages.deletedAt),
  ];
  if (beforeRaw) {
    const beforeMs = Number(beforeRaw);
    const beforeDate = Number.isFinite(beforeMs) ? new Date(beforeMs) : new Date(beforeRaw);
    if (!Number.isNaN(beforeDate.getTime())) {
      conditions.push(
        beforeId && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(beforeId)
          ? sql`(${messages.createdAt}, ${messages.id}) < (
              SELECT anchor.created_at, anchor.id FROM ${messages} AS anchor
              WHERE anchor.id = ${beforeId}::uuid AND anchor.channel_id = ${channelId}::uuid
            )`
          : lt(messages.createdAt, beforeDate)
      );
    }
  }

  const rowsDesc = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1);

  const hasMore = rowsDesc.length > limit;
  const pageRows = (hasMore ? rowsDesc.slice(0, limit) : rowsDesc).reverse();

  return c.json({
    messages: await formatMessagesWithReplyPreviews(channelId, pageRows, userId),
    hasMore,
    nextCursor: hasMore && pageRows[0] ? pageRows[0].createdAt.getTime() : null,
    nextCursorId: hasMore ? pageRows[0]?.id : undefined,
  });
});

app.put('/api/channels/:channelId/activity-read/:messageId', async c => {
  const channelId = c.req.param('channelId');
  const messageId = c.req.param('messageId');
  const userId = getRequestUserId(c);
  if (!await hasWorkspaceAccess(userId, c.get('authOrgId'))) return c.json({error:'Forbidden'}, 403);
  const input = await c.req.json<{grouped?: boolean; unread?: boolean; activityAt?: number}>().catch(() => null);
  if (!MESSAGE_ID_PATTERN.test(messageId) || typeof input?.unread !== 'boolean' || typeof input.grouped !== 'boolean' ||
      !Number.isSafeInteger(input.activityAt)) return c.json({error:'Invalid activity selection'}, 400);
  const updated = await setActivityRead(db, channelId, userId, messageId, input.grouped, input.unread, input.activityAt!);
  return updated ? c.json({ok:true}) : c.json({error:'Activity changed or unavailable'}, 409);
});

app.get('/api/activity', async (c) => {
  const userId = getRequestUserId(c, c.req.query('userId'));
  const organizationId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(userId, organizationId))) return c.json({ error: 'Forbidden' }, 403);
  const includeRead = c.req.query('includeRead') === 'true';
  const [marks, channelRows, readRows, threadReadRows, currentUserRows] = await Promise.all([
    loadActivityMarks(db, userId),
    db.select().from(channels).where(channelAccessCondition(userId)).orderBy(asc(channels.createdAt)),
    db.select().from(channelReads).where(eq(channelReads.userId, userId)),
    db.select().from(threadReads).where(eq(threadReads.userId, userId)),
    db
      .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
      .from(authSchema.user)
      .where(eq(authSchema.user.id, userId))
      .limit(1),
  ]);

  const currentUserName = currentUserRows[0]
    ? resolveDisplayName(currentUserRows[0].name, currentUserRows[0].email)
    : undefined;
  const readMap = new Map(readRows.map((r) => [r.channelId, r]));
  const threadReadMap = new Map(threadReadRows.map((r) => [r.rootMessageId, r.lastReadAt]));

  const activeChannels = channelRows.filter((ch) => {
    if (ch.archived || !channelBelongsToOrg(ch, organizationId)) {
      return false;
    }
    const readRow = readMap.get(ch.id);
    if (readRow?.hidden || readRow?.muted) return false;
    return true;
  });

  if (activeChannels.length === 0) {
    return c.json({ totalUnread: 0, items: [] });
  }

  const channelMap = new Map(activeChannels.map((ch) => [ch.id, ch]));
  const effectiveActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed' AND ${messages.updatedAt} IS NOT NULL THEN ${messages.updatedAt} ELSE ${messages.createdAt} END`;
  const rows = await db
    .select({
      msg: messages,
      activityAt: effectiveActivityAt,
      rootUnread: sql<boolean>`(${unreadRootCondition(userId)})`,
    })
    .from(messages)
    .where(
      and(
        inArray(messages.channelId, activeChannels.map((ch) => ch.id)),
        includeRead ? undefined : sql`(${messages.threadId} IS NOT NULL OR (${unreadRootCondition(userId)}) OR EXISTS (
          SELECT 1 FROM activity_read_marks WHERE user_id = ${userId} AND scope = ${messages.id} AND unread))`,
        isNull(messages.deletedAt),
        sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`
      )
    )
    .orderBy(desc(effectiveActivityAt))
    .limit(300);

  const senderUserIds = [...new Set(rows.map((r) => r.msg.senderUserId).filter((id): id is string => Boolean(id)))];
  const senderAgentIds = [...new Set(rows.map((r) => r.msg.senderAgentId).filter((id): id is string => Boolean(id)))];
  const [userRows, profileRows] = await Promise.all([
    senderUserIds.length > 0
      ? db
          .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
          .from(authSchema.user)
          .where(inArray(authSchema.user.id, senderUserIds))
      : Promise.resolve([]),
    senderAgentIds.length > 0
      ? db
          .select({
            id: agentProfiles.agentId,
            displayName: agentProfiles.displayName,
            defaultName: agentProfiles.defaultName,
          })
          .from(agentProfiles)
          .where(inArray(agentProfiles.agentId, senderAgentIds))
      : Promise.resolve([]),
  ]);

  const userNameMap = new Map(userRows.map((u) => [u.id, resolveDisplayName(u.name, u.email)]));
  if (currentUserRows[0]) {
    userNameMap.set(currentUserRows[0].id, currentUserName!);
  }
  const botNameMap = new Map<string, string>();
  for (const p of profileRows) {
    botNameMap.set(p.id, p.displayName?.trim() || p.defaultName?.trim() || p.id);
  }

  const senderNameFor = (m: typeof messages.$inferSelect) =>
    m.senderUserId
      ? userNameMap.get(m.senderUserId) || m.senderUserId
      : m.senderAgentId
        ? botNameMap.get(m.senderAgentId) || m.senderAgentId
        : 'Unknown';

  type ActivityDto = {
    id: string;
    kind: 'mention' | 'thread' | 'dm';
    channelId: string;
    channelName: string;
    channelKind: 'channel' | 'dm';
    threadId?: string;
    messageId: string;
    senderName: string;
    excerpt: string;
    unreadCount: number;
    createdAt: number;
    message: ReturnType<typeof formatMessageRow>;
  };

  const items: ActivityDto[] = [];
  const threadGroups = new Map<
    string,
    { latest: typeof messages.$inferSelect; activityMs: number; count: number; hasMention: boolean }
  >();

  for (const { msg, activityAt, rootUnread } of rows) {
    const ch = channelMap.get(msg.channelId);
    if (!ch) continue;
    const channelLastRead = readMap.get(ch.id)?.lastReadAt;
    const activityMs = new Date(activityAt).getTime();

    if (msg.threadId) {
      const watermark = threadReadMap.get(msg.threadId) ?? channelLastRead;
      const natural = watermark && activityMs <= watermark.getTime() ? 0 : 1;
      const isMention = messageMentionsUser(msg.content, currentUserName);
      const existing = threadGroups.get(msg.threadId);
      if (!existing) {
        threadGroups.set(msg.threadId, {
          latest: msg,
          activityMs,
          count: natural,
          hasMention: isMention,
        });
      } else {
        existing.count += natural;
        if (isMention) existing.hasMention = true;
      }
      if (isMention) {
        items.push({
          id: `mention:${msg.id}`,
          kind: 'mention',
          channelId: ch.id,
          channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.soloTitle || ch.name,
          channelKind: ch.kind as 'channel' | 'dm',
          threadId: msg.threadId,
          messageId: msg.id,
          senderName: senderNameFor(msg),
          excerpt: msg.content.trim().slice(0, 140) || '[Attachment]',
          unreadCount: markedActivityCount(marks.get('message:' + msg.id), activityMs, natural),
          createdAt: activityMs,
          message: formatMessageRow(msg),
        });
      }
    } else {
      const isMention = messageMentionsUser(msg.content, currentUserName);
      if (isMention || ch.kind === 'dm') {
        items.push({
          id: `${isMention ? 'mention' : 'dm'}:${msg.id}`,
          kind: isMention ? 'mention' : 'dm',
          channelId: ch.id,
          channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.soloTitle || ch.name,
          channelKind: ch.kind as 'channel' | 'dm',
          messageId: msg.id,
          senderName: senderNameFor(msg),
          excerpt: msg.content.trim().slice(0, 140) || '[Attachment]',
          unreadCount: markedActivityCount(marks.get('message:' + msg.id), activityMs, rootUnread ? 1 : 0),
          createdAt: activityMs,
          message: formatMessageRow(msg),
        });
      }
    }
  }

  for (const [rootId, group] of threadGroups) {
    const ch = channelMap.get(group.latest.channelId);
    if (!ch) continue;
    items.push({
      id: `thread:${rootId}`,
      kind: 'thread',
      channelId: ch.id,
      channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.soloTitle || ch.name,
      channelKind: ch.kind as 'channel' | 'dm',
      threadId: rootId,
      messageId: group.latest.id,
      senderName: senderNameFor(group.latest),
      excerpt: group.latest.content.trim().slice(0, 140) || '[Attachment]',
      unreadCount: markedActivityCount(marks.get('thread:' + rootId), group.activityMs, group.count),
      createdAt: group.activityMs,
      message: formatMessageRow(group.latest),
    });
  }

  items.sort((a, b) => b.createdAt - a.createdAt);
  const unreadItems = items.filter(item => item.unreadCount > 0);
  return c.json({
    totalUnread: unreadItems.length,
    items: (includeRead ? items : unreadItems).slice(0, 50),
  });
});

app.get('/api/search', async (c) => {
  const q = (c.req.query('q') || '').trim();
  const channelId = c.req.query('channelId');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const organizationId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(userId, organizationId))) return c.json({ error: 'Forbidden' }, 403);
  if (!q) return c.json({ results: [] });

  const searchChannels = await db
    .select({
      id: channels.id,
      kind: channels.kind,
      dmKey: channels.dmKey,
      organizationId: channels.organizationId,
    })
    .from(channels)
    .where(and(channelAccessCondition(userId), channelId ? eq(channels.id, channelId) : undefined,
      sql`(NOT ${channels.archived} OR ${channels.createdByUserId} = ${userId} OR EXISTS (
        SELECT 1 FROM ${channelMembers} WHERE ${channelMembers.channelId} = ${channels.id}
          AND ${channelMembers.userId} = ${userId}))`,
    ));
  const allowed = searchChannels.filter(
    (channel) => channelBelongsToOrg(channel, organizationId),
  );
  if (!allowed.length) return c.json({ results: [] });

  const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;

  const rows = await db
    .select()
    .from(messages)
    .where(and(
      isNull(messages.deletedAt),
      ilike(messages.content, pattern),
      inArray(messages.channelId, allowed.map((channel) => channel.id))
    ))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(30);

  return c.json({
    results: rows.map((m) => formatMessageRow(m)),
  });
});

app.put('/api/channels/:channelId/pin', async c => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string; pinned: boolean }>();
  if (typeof body.pinned !== 'boolean') return c.json({ error: 'Expected a pin setting' }, 400);
  const userId = getRequestUserId(c, body.userId);
  await db.insert(channelReads).values({ channelId, userId, pinned: body.pinned })
    .onConflictDoUpdate({ target: [channelReads.channelId, channelReads.userId], set: { pinned: body.pinned } });
  return c.json({ pinned: body.pinned });
});

app.get('/api/channels/:channelId/canvas', async c => {
  const result = await channelCanvas(db, c.req.param('channelId'), getRequestUserId(c, c.req.query('userId')));
  return c.json(result.body, result.status);
});

app.put('/api/channels/:channelId/canvas', async c => {
  const body = await c.req.json<{ userId?: string; revision: number; content: string }>();
  if (!Number.isSafeInteger(body.revision) || body.revision < 0 || typeof body.content !== 'string') {
    return c.json({ error: 'Invalid canvas revision or content' }, 400);
  }
  const result = await channelCanvas(db, c.req.param('channelId'), getRequestUserId(c, body.userId), body);
  return c.json(result.body, result.status);
});

/** Pinned Messages (agentes-chat pins) */
app.get('/api/channels/:channelId/pins', async (c) => {
  const channelId = c.req.param('channelId');
  const pins = await listPinnedMessages(channelId);
  return c.json({ pins });
});

app.post('/api/channels/:channelId/pins', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ messageId?: string; userId?: string }>();
  if (!body.messageId) return c.json({ error: 'messageId required' }, 400);

  await db
    .insert(messagePins)
    .values({
      channelId,
      messageId: body.messageId,
      pinnedByUserId: getRequestUserId(c, body.userId),
    })
    .onConflictDoNothing();

  const pins = await listPinnedMessages(channelId);
  const channel = await resolveRouteChannel(c, channelId);
  void broadcastChannel({ type: 'pins.updated', payload: { channelId, pins } }, channel ?? channelId).catch((err) => {
    console.error('[Server] Broadcast pins failed:', err);
  });
  return c.json({ pins });
});

app.delete('/api/channels/:channelId/pins/:messageId', async (c) => {
  const channelId = c.req.param('channelId');
  const messageId = c.req.param('messageId');
  await db
    .delete(messagePins)
    .where(and(eq(messagePins.channelId, channelId), eq(messagePins.messageId, messageId)));

  const pins = await listPinnedMessages(channelId);
  const channel = await resolveRouteChannel(c, channelId);
  void broadcastChannel({ type: 'pins.updated', payload: { channelId, pins } }, channel ?? channelId).catch((err) => {
    console.error('[Server] Broadcast pins failed:', err);
  });
  return c.json({ pins });
});

/** Healthcheck endpoint for Docker / reverse proxy */
app.get('/healthz', (c) =>
  c.json({ ok: true, db: dbDriver, storage: uploadStorage.driver }),
);

async function notifyMobileMembers(channel: typeof channels.$inferSelect, message: typeof messages.$inferSelect) {
  if (!channel.organizationId) return;
  const recipients = channel.kind === 'dm'
    ? (channel.dmKey || '').split('|').filter(key => key.startsWith('u:')).map(key => key.slice(2))
    : (await db.select({ userId: channelMembers.userId }).from(channelMembers)
        .where(eq(channelMembers.channelId, channel.id))).flatMap(row => row.userId ? [row.userId] : []);
  const peers = recipients.filter(id => id !== message.senderUserId && id !== message.senderAgentId);
  if (!peers.length) return;
  const devices = await db.select({ token: pushDevices.token }).from(pushDevices)
    .innerJoin(authSchema.member, and(eq(authSchema.member.userId, pushDevices.userId),
      eq(authSchema.member.organizationId, channel.organizationId)))
    .leftJoin(channelReads, and(eq(channelReads.userId, pushDevices.userId), eq(channelReads.channelId, channel.id)))
    .where(and(inArray(pushDevices.userId, peers), sql`coalesce(${channelReads.muted}, false) = false`));
  const endpoint = process.env.EXPO_PUSH_ENDPOINT || 'https://exp.host/--/api/v2/push/send';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (process.env.EXPO_ACCESS_TOKEN) headers.Authorization = 'Bearer ' + process.env.EXPO_ACCESS_TOKEN;
  for (let offset = 0; offset < devices.length; offset += 100) {
    const batch = devices.slice(offset, offset + 100).map(({token}) => ({
      to: token, title: 'Bubai', body: '你有一条新消息', channelId: 'messages', sound: 'default',
      data: { organizationId: channel.organizationId, channelId: channel.id, threadId: message.threadId, messageId: message.id },
    }));
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Push relay returned HTTP ' + response.status);
    const result = await response.json() as { data?: {status: string; details?: {error?: string}}[] };
    for (const [index, ticket] of (result.data || []).entries()) {
      if (ticket.details?.error === 'DeviceNotRegistered' && batch[index]) {
        await db.delete(pushDevices).where(eq(pushDevices.token, batch[index]!.to));
      }
    }
  }
}

function queueMobileNotifications(channel: typeof channels.$inferSelect, message: typeof messages.$inferSelect) {
  void notifyMobileMembers(channel, message).catch(error => console.warn('Mobile push delivery failed', String(error)));
}

app.post('/api/push/register', async c => {
  const userId = c.get('authUserId');
  if (!userId) return c.json({ error: 'Sign in to register notifications' }, 401);
  const body = await c.req.json<{ token?: string; platform?: string }>().catch(() => null);
  if (!body || typeof body.token !== 'string' || !/^(?:Expo|Exponent)PushToken\[[\w-]+\]$/.test(body.token) || body.token.length > 4096 ||
      (body.platform !== 'ios' && body.platform !== 'android')) {
    return c.json({ error: 'Invalid device registration' }, 400);
  }
  const { token, platform } = body;
  await db.insert(pushDevices).values({ token, userId, platform }).onConflictDoUpdate({
    target: pushDevices.token, set: { userId, platform },
  });
  return c.json({ ok: true });
});

app.delete('/api/push/register', async c => {
  const userId = c.get('authUserId');
  if (!userId) return c.json({ error: 'Sign in to manage notifications' }, 401);
  const body = await c.req.json<{ token?: string }>().catch(() => null);
  if (!body || typeof body.token !== 'string') return c.json({ error: 'Missing token' }, 400);
  await db.delete(pushDevices).where(and(eq(pushDevices.token, body.token), eq(pushDevices.userId, userId)));
  return c.json({ ok: true });
});

app.post('/api/uploads', async (c) => {
  const form = await c.req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    return c.json({ error: 'Missing file field' }, 400);
  }
  const turnChannelId = c.get('uploadTurnChannelId');
  const channelId = turnChannelId ?? form.get('channelId');
  const draftId = form.get('soloDraftId');
  let privateChannelId: string | null = null;
  if (draftId !== null) {
    const userId = c.get('authUserId');
    const orgId = c.get('authOrgId');
    if (!userId) return c.json({ error: 'Sign in to attach a Solo file' }, 401);
    if (channelId || typeof draftId !== 'string' || !MESSAGE_ID_PATTERN.test(draftId)) {
      return c.json({ error: 'Invalid Solo draft' }, 400);
    }
    if (!orgId || form.get('organizationId') !== orgId) return c.json({ error: 'The active community changed' }, 409);
    if (!(await hasWorkspaceAccess(userId, orgId))) return c.json({ error: 'Community membership required' }, 403);
    const [existing] = await db.select({ id: channels.id }).from(channels).where(eq(channels.id, draftId));
    if (existing) return c.json({ error: 'This draft is no longer available' }, 409);
    privateChannelId = draftId;
  } else if (channelId) {
    if (typeof channelId !== 'string' || !MESSAGE_ID_PATTERN.test(channelId)) return c.json({ error: 'Invalid channel' }, 400);
    const [channel] = await db.select().from(channels).where(eq(channels.id, channelId)).limit(1);
    if (!channel || (!turnChannelId && (!channelBelongsToOrg(channel, c.get('authOrgId')) ||
        !(await hasWorkspaceAccess(getRequestUserId(c), c.get('authOrgId'))) ||
        !(await canReadChannel(channel, getRequestUserId(c)))))) return c.json({ error: 'Channel not found' }, 404);
    if (channel.kind === 'dm' || channel.visibility === 'private') privateChannelId = channel.id;
  }
  const id = randomUUID();
  const safeName = file.name.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_').slice(0, 120);
  const storedName = `${id}-${safeName}`;
  const mimeType = file.type || 'application/octet-stream';
  const bytes = await file.arrayBuffer();
  const fileInfo = { id, name: file.name, mimeType, size: file.size };
  // Register access before writing the object. A failed database write must never
  // leave private bytes available through the legacy unindexed download route.
  await db.insert(uploads).values({
    storedName, mimeType, privateChannelId,
    organizationId: c.get('authOrgId'),
    uploadedByUserId: c.get('authUserId'),
    pendingAttachment: draftId ? { ...fileInfo, url: '/api/uploads/' + encodeURIComponent(storedName) } : null,
  });
  const { url } = await uploadStorage.put(storedName, bytes, mimeType, Boolean(channelId && !privateChannelId));
  return c.json({ attachment: { ...fileInfo, url } }, 201);
});

// A profile image follows its owner to the communities where the owner is a member.
// Only the exact, current, self-uploaded raster image can use this exception.
async function canReadMemberAvatar(orgId: string, viewerId: string, ownerId: string, filename: string) {
  const peers = await db
    .select({ id: authSchema.user.id, image: authSchema.user.image })
    .from(authSchema.member)
    .innerJoin(authSchema.user, eq(authSchema.user.id, authSchema.member.userId))
    .where(and(eq(authSchema.member.organizationId, orgId), inArray(authSchema.member.userId, [viewerId, ownerId])));
  if (!peers.some(p => p.id === viewerId)) return false;
  const profileImage = peers.find(p => p.id === ownerId)?.image;
  const assetPath = '/api/uploads/' + encodeURIComponent(filename);
  const publicBase = (process.env.PUBLIC_URL || process.env.BETTER_AUTH_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
  return profileImage === assetPath || profileImage === publicBase + assetPath;
}

async function hasRasterSignature(filename: string, mime: string) {
  const prefix = await uploadStorage.get(filename, 'bytes=0-15');
  if (prefix?.status !== 206) return false;
  const bytes = Buffer.from(await prefix.arrayBuffer());
  const ascii = bytes.toString('latin1');
  switch (mime) {
    case 'image/png': return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg': return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/gif': return /^(GIF87a|GIF89a)/.test(ascii);
    case 'image/webp': return ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
    case 'image/avif': return ascii.slice(4, 8) === 'ftyp' && /^(avif|avis)$/.test(ascii.slice(8, 12));
    case 'image/heic':
    case 'image/heif': return ascii.slice(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii.slice(8, 12));
    default: return false;
  }
}

app.get('/api/uploads/:filename', async (c) => {
  const filename = path.basename(c.req.param('filename'));
  const authOrgId = c.get('authOrgId');
  const authUserId = c.get('authUserId');
  let sharedAvatarType: string | undefined;
  const [meta] = await db.select().from(uploads).where(eq(uploads.storedName, filename)).limit(1);
  if (meta?.pendingAttachment) {
    if (!authUserId || meta.uploadedByUserId !== authUserId || !authOrgId || meta.organizationId !== authOrgId ||
        !(await hasWorkspaceAccess(authUserId, authOrgId))) return c.json({ error: 'Forbidden' }, 403);
  } else if (meta?.privateChannelId) {
    if (c.get('uploadTurnChannelId') !== meta.privateChannelId) {
      const [channel] = await db.select().from(channels).where(eq(channels.id, meta.privateChannelId)).limit(1);
      const viewerId = getRequestUserId(c);
      if (!channel || !channelBelongsToOrg(channel, authOrgId) || !(await hasWorkspaceAccess(viewerId, authOrgId)) ||
          !(await canReadChannel(channel, viewerId))) return c.json({ error: 'Forbidden' }, 403);
    }
  } else if (meta?.organizationId && meta.organizationId !== authOrgId &&
      (!authUserId || meta.uploadedByUserId !== authUserId)) {
    const imageType = meta.mimeType;
    if (!authOrgId || !authUserId || !meta.uploadedByUserId || !imageType?.startsWith('image/') ||
        !await canReadMemberAvatar(authOrgId, authUserId, meta.uploadedByUserId, filename) ||
        !await hasRasterSignature(filename, imageType)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    sharedAvatarType = imageType;
  }
  const res = await uploadStorage.get(filename, c.req.header('Range'));
  if (!res) {
    return c.json({ error: 'File not found' }, 404);
  }
  if (AUTH_REQUIRED || meta?.privateChannelId) res.headers.set('Cache-Control', 'private, no-store');
  if (sharedAvatarType) {
    res.headers.set('Content-Type', sharedAvatarType);
    res.headers.set('X-Content-Type-Options', 'nosniff');
    res.headers.set('Cache-Control', 'private, no-store');
  }
  return res;
});

app.get('/api/channels/:channelId/threads/:rootMessageId/preview', async (c) => {
  const channelId = c.req.param('channelId');
  const rootMessageId = c.req.param('rootMessageId');
  const [root] = await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.channelId, channelId),
      eq(messages.id, rootMessageId),
      isNull(messages.threadId),
      isNull(messages.deletedAt)
    ));
  if (!root) return c.json({ error: 'Thread root not found' }, 404);

  const userId = getRequestUserId(c, c.req.query('userId'));
  const [{ replyCount, replyPreviews, unreadReplyCount }] = await formatMessagesWithReplyPreviews(channelId, [root], userId);
  return c.json({ replyCount, replyPreviews, unreadReplyCount: unreadReplyCount ?? 0 });
});

/** Thread detail */
app.get('/api/channels/:channelId/threads/:rootMessageId', async (c) => {
  const channelId = c.req.param('channelId');
  const rootMessageId = c.req.param('rootMessageId');
  const [[root], replies, pinRows] = await Promise.all([
    db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.id, rootMessageId),
          isNull(messages.deletedAt)
        )
      ),
    db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.threadId, rootMessageId),
          isNull(messages.deletedAt)
        )
      )
      .orderBy(asc(messages.createdAt)),
    db.select({ messageId: messagePins.messageId }).from(messagePins)
      .where(eq(messagePins.channelId, channelId)),
  ]);
  if (!root) return c.json({ error: 'Thread root not found' }, 404);

  const reactionMap = await getReactionsForMessages([root.id, ...replies.map((r) => r.id)]);
  const pinned = new Set(pinRows.map((pin) => pin.messageId));

  return c.json({
    root: formatMessageRow(root, replies.length, reactionMap.get(root.id) || [], pinned.has(root.id)),
    replies: replies.map((r) => formatMessageRow(r, 0, reactionMap.get(r.id) || [], pinned.has(r.id))),
  });
});

app.patch('/api/messages/:messageId', async (c) => {
  const messageId = c.req.param('messageId');
  const userId = getRequestUserId(c);
  const organizationId = c.get('authOrgId');
  const body = await c.req.json<{ content?: string }>();
  const content = body.content?.trim();
  if (!content) return c.json({ error: 'Content required' }, 400);

  const [found] = await db
    .select({ msg: messages, ch: channels })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
  if (!found) return c.json({ error: 'Message not found' }, 404);
  const { msg: existing, ch } = found;
  if (!(await canReadChannel(ch, userId)) || !channelBelongsToOrg(ch, organizationId)) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  if (existing.senderUserId && existing.senderUserId !== userId) {
    return c.json({ error: 'Only the message author can edit this message' }, 403);
  }

  const [updated] = await db
    .update(messages)
    .set({ content, updatedAt: new Date() })
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
    .returning();
  if (!updated) return c.json({ error: 'Message not found' }, 404);

  const rx = (await getReactionsForMessages([updated.id])).get(updated.id) || [];
  const dto = formatMessageRow(updated, 0, rx);
  void broadcastChannel({ type: 'message.updated', payload: dto }, ch).catch((err) => {
    console.error('[Server] Broadcast message update failed:', err);
  });
  return c.json({ message: dto });
});

app.delete('/api/messages/:messageId', async (c) => {
  const messageId = c.req.param('messageId');
  const userId = getRequestUserId(c);
  const organizationId = c.get('authOrgId');
  const [found] = await db
    .select({ msg: messages, ch: channels })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
  if (!found) return c.json({ error: 'Message not found' }, 404);
  const { msg: existing, ch } = found;
  if (!(await canReadChannel(ch, userId)) || !channelBelongsToOrg(ch, organizationId)) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  if (existing.senderUserId && existing.senderUserId !== userId) {
    return c.json({ error: 'Only the message author can delete this message' }, 403);
  }

  const [deleted] = await db
    .update(messages)
    .set({ deletedAt: new Date() })
    .where(eq(messages.id, messageId))
    .returning();
  if (!deleted) return c.json({ error: 'Message not found' }, 404);

  void broadcastChannel(
    {
      type: 'message.deleted',
      payload: {
        id: deleted.id,
        channelId: deleted.channelId,
        threadId: deleted.threadId || undefined,
      },
    },
    ch,
  ).catch((err) => {
    console.error('[Server] Broadcast message delete failed:', err);
  });
  return c.json({ ok: true, id: deleted.id });
});

app.post('/api/messages/:messageId/reactions', async (c) => {
  const messageId = c.req.param('messageId');
  const organizationId = c.get('authOrgId');
  const body = await c.req.json<{ userId?: string; emoji?: string }>();
  const userId = getRequestUserId(c, body.userId);
  const emoji = body.emoji?.trim();
  if (!emoji) return c.json({ error: 'Emoji required' }, 400);

  const [found] = await db
    .select({ id: messages.id, ch: channels })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
  if (!found) return c.json({ error: 'Message not found' }, 404);
  const { ch } = found;
  if (!(await canReadChannel(ch, userId)) || !channelBelongsToOrg(ch, organizationId)) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  await db.execute(sql`
    WITH deleted AS (
      DELETE FROM ${messageReactions}
      WHERE ${messageReactions.messageId} = ${messageId}
        AND ${messageReactions.userId} = ${userId}
        AND ${messageReactions.emoji} = ${emoji}
      RETURNING ${messageReactions.emoji}
    )
    INSERT INTO ${messageReactions} (message_id, user_id, emoji)
    SELECT ${messageId}, ${userId}, ${emoji}
    WHERE NOT EXISTS (SELECT 1 FROM deleted)
    ON CONFLICT DO NOTHING
  `);

  const reactions = (await getReactionsForMessages([messageId])).get(messageId) || [];
  void broadcastChannel({ type: 'reaction.updated', payload: { messageId, reactions } }, ch).catch((err) => {
    console.error('[Server] Broadcast reaction update failed:', err);
  });
  return c.json({ messageId, reactions });
});

// Reconcile sidebar badges after a WebSocket gap without reloading the workspace.
app.get('/api/unread', async (c) => {
  const userId = getRequestUserId(c, c.req.query('userId'));
  const channelId = c.req.query('channelId');
  if (channelId && !MESSAGE_ID_PATTERN.test(channelId)) return c.json({ error: 'Invalid channel ID' }, 400);
  const orgId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(userId, orgId))) return c.json({ error: 'Forbidden' }, 403);
  const [rows, [user]] = await Promise.all([
    db.select({ channel: channels, read: channelReads }).from(channels)
      .leftJoin(channelReads, and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)))
      .where(and(channelAccessCondition(userId), channelId ? eq(channels.id, channelId) : undefined,
        orgId ? sql`(${channels.organizationId} = ${orgId} OR ${channels.organizationId} IS NULL)` : undefined)),
    db.select({ name: authSchema.user.name, email: authSchema.user.email }).from(authSchema.user).where(eq(authSchema.user.id, userId)),
  ]);
  const name = user && resolveDisplayName(user.name, user.email);
  const visible = rows.filter(({ channel, read }) => !read?.hidden && channelBelongsToOrg(channel, orgId));
  const unreadByChannel = await batchChannelUnreadCounts(
    visible.map(({ channel }) => channel.id),
    userId,
    name,
  );
  const summaries = visible.map(({ channel, read }) => {
    const counts = unreadByChannel.get(channel.id);
    const rawUnread = counts?.rawUnread ?? 0;
    const markedUnread = Boolean(read?.markedUnread);
    return {
      id: channel.id,
      markedUnread,
      firstUnreadMessageId: counts?.firstUnreadMessageId,
      mentionCount: counts?.mentionCount ?? 0,
      threadUnreadCount: counts?.threadUnreadCount ?? 0,
      unreadCount: markedUnread ? Math.max(1, rawUnread) : rawUnread,
      lastReadAt: read?.lastReadAt.getTime(),
    };
  });
  return c.json({ channels: summaries });
});

app.post('/api/channels/:channelId/read-visible', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string; messages?: VisibleRoot[] }>().catch(() => null);
  if (!body || !Array.isArray(body.messages) || !body.messages.length || body.messages.length > 100 ||
    !body.messages.every(row => row && typeof row.id === 'string' && MESSAGE_ID_PATTERN.test(row.id)
      && Number.isSafeInteger(row.activityAt))) {
    return c.json({ error: 'Expected 1–100 visible message IDs and activity timestamps' }, 400);
  }
  const userId = getRequestUserId(c, body.userId);
  const preloaded = c.get('resolvedChannel');
  const channel = preloaded !== undefined
    ? preloaded
    : (await db.select().from(channels).where(eq(channels.id, channelId)))[0] ?? null;
  const needsAccessCheck = preloaded === undefined || (!c.get('authUserId') && Boolean(body.userId));
  if (!channel || !channelBelongsToOrg(channel, c.get('authOrgId')) ||
    (needsAccessCheck && !(await canReadChannel(channel, userId)))) {
    return c.json({ error: 'Channel not found' }, 404);
  }
  const acknowledgedIds = await acknowledgeVisibleRoots(db, channelId, userId, body.messages);
  const [[user], [read]] = await Promise.all([
    db.select({ name: authSchema.user.name, email: authSchema.user.email }).from(authSchema.user).where(eq(authSchema.user.id, userId)),
    db.select().from(channelReads).where(and(eq(channelReads.channelId, channelId), eq(channelReads.userId, userId))),
  ]);
  const { rawUnread, firstUnreadMessageId, mentionCount } = await channelUnreadCounts(channelId, userId,
    user && resolveDisplayName(user.name, user.email));
  const markedUnread = Boolean(read?.markedUnread);
  return c.json({ acknowledgedIds, unreadCount: markedUnread ? Math.max(1, rawUnread) : rawUnread, firstUnreadMessageId, mentionCount, markedUnread });
});

app.post('/api/channels/:channelId/read', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req
    .json<{ userId?: string; includeThreads?: boolean }>()
    .catch(() => ({ userId: undefined, includeThreads: false }));
  const userId = getRequestUserId(c, body.userId);
  const now = new Date();

  let threadWritePromise: Promise<unknown> = Promise.resolve();
  if (body.includeThreads) {
    const threadRows = await db
      .selectDistinct({ threadId: messages.threadId })
      .from(messages)
      .where(and(eq(messages.channelId, channelId), isNotNull(messages.threadId), isNull(messages.deletedAt)));
    const threadValues = threadRows
      .filter((row): row is { threadId: string } => Boolean(row.threadId))
      .map((row) => ({ channelId, rootMessageId: row.threadId, userId, lastReadAt: now }));
    if (threadValues.length > 0) {
      threadWritePromise = db
        .insert(threadReads)
        .values(threadValues)
        .onConflictDoUpdate({
          target: [threadReads.rootMessageId, threadReads.userId],
          set: { lastReadAt: sql`greatest(${threadReads.lastReadAt}, excluded.last_read_at)` },
        });
    }
  } else {
    const [existingRead] = await db
      .select({ lastReadAt: channelReads.lastReadAt })
      .from(channelReads)
      .where(and(eq(channelReads.channelId, channelId), eq(channelReads.userId, userId)));
    const prevLastRead = existingRead?.lastReadAt ?? new Date(0);
    // Preserve independent thread unread state for threads that already had unread replies
    // before entering this channel so opening the channel only clears top-level unread.
    const unreadThreadRows = await db
      .selectDistinct({ threadId: messages.threadId })
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          isNotNull(messages.threadId),
          isNull(messages.deletedAt),
          sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
          sql`${messageActivityAt} > ${prevLastRead.toISOString()}::timestamptz`
        )
      );
    const preserveValues = unreadThreadRows
      .filter((row): row is { threadId: string } => Boolean(row.threadId))
      .map((row) => ({ channelId, rootMessageId: row.threadId, userId, lastReadAt: prevLastRead }));
    if (preserveValues.length > 0) {
      threadWritePromise = db
        .insert(threadReads)
        .values(preserveValues)
        .onConflictDoNothing();
    }
  }

  await Promise.all([
    threadWritePromise,
    db
      .insert(channelReads)
      .values({ channelId, userId, lastReadAt: now, markedUnread: false, hidden: false })
      .onConflictDoUpdate({
        target: [channelReads.channelId, channelReads.userId],
        set: { lastReadAt: sql`greatest(${channelReads.lastReadAt}, excluded.last_read_at)`, markedUnread: false, hidden: false },
      }),
    db.execute(sql`DELETE FROM visible_root_reads r USING ${messages}
      WHERE r.message_id = ${messages.id} AND ${messages.channelId} = ${channelId}
        AND r.user_id = ${userId} AND r.activity_at <= ${now.toISOString()}::timestamptz`),
  ]);
  return c.json({ ok: true, channelId, userId, lastReadAt: now.getTime() });
});

app.post('/api/channels/:channelId/threads/:rootMessageId/read', async (c) => {
  const channelId = c.req.param('channelId');
  const rootMessageId = c.req.param('rootMessageId');
  const body = await c.req.json<{ userId?: string }>().catch(() => ({ userId: undefined }));
  const userId = getRequestUserId(c, body.userId);
  const now = new Date();
  await db
    .insert(threadReads)
    .values({ channelId, rootMessageId, userId, lastReadAt: now })
    .onConflictDoUpdate({
      target: [threadReads.rootMessageId, threadReads.userId],
      set: { lastReadAt: sql`greatest(${threadReads.lastReadAt}, excluded.last_read_at)` },
    });
  return c.json({ ok: true, channelId, rootMessageId, userId, lastReadAt: now.getTime() });
});

app.post('/api/channels/:channelId/unread', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string }>().catch(() => ({ userId: undefined }));
  const userId = getRequestUserId(c, body.userId);
  await db
    .insert(channelReads)
    .values({ channelId, userId, markedUnread: true })
    .onConflictDoUpdate({
      target: [channelReads.channelId, channelReads.userId],
      set: { markedUnread: true },
    });
  return c.json({ ok: true, channelId, userId, markedUnread: true });
});

app.post('/api/channels/:channelId/mute', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string; muted?: boolean }>();
  const userId = getRequestUserId(c, body.userId);
  const muted = Boolean(body.muted);
  await db
    .insert(channelReads)
    .values({ channelId, userId, muted })
    .onConflictDoUpdate({
      target: [channelReads.channelId, channelReads.userId],
      set: { muted },
    });
  return c.json({ ok: true, channelId, userId, muted });
});

app.post('/api/channels/:channelId/hide', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string; hidden?: boolean }>();
  const userId = getRequestUserId(c, body.userId);
  const hidden = body.hidden !== undefined ? Boolean(body.hidden) : true;
  await db
    .insert(channelReads)
    .values({ channelId, userId, hidden })
    .onConflictDoUpdate({
      target: [channelReads.channelId, channelReads.userId],
      set: { hidden },
    });
  return c.json({ ok: true, channelId, userId, hidden });
});

app.post('/api/channels/:channelId/placement', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{
    userId?: string;
    starred?: boolean;
    groupId?: string | null;
  }>();
  const userId = getRequestUserId(c, body.userId);
  const insertStarred = body.starred !== undefined ? Boolean(body.starred) : false;
  const insertGroupId = body.groupId !== undefined ? (body.groupId ? body.groupId : null) : null;
  const updateSet: { starred?: boolean; groupId?: string | null } = {};
  if (body.starred !== undefined) updateSet.starred = Boolean(body.starred);
  if (body.groupId !== undefined) updateSet.groupId = body.groupId ? body.groupId : null;

  const [saved] = await db
    .insert(channelReads)
    .values({ channelId, userId, starred: insertStarred, groupId: insertGroupId })
    .onConflictDoUpdate({
      target: [channelReads.channelId, channelReads.userId],
      set: Object.keys(updateSet).length > 0 ? updateSet : { starred: sql`${channelReads.starred}` },
    })
    .returning({ starred: channelReads.starred, groupId: channelReads.groupId });

  return c.json({
    ok: true,
    channelId,
    userId,
    starred: Boolean(saved?.starred),
    groupId: saved?.groupId ?? null,
  });
});

app.patch('/api/channels/:channelId/archive', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string; archived?: boolean }>();
  const userId = getRequestUserId(c, body.userId);
  const archived = Boolean(body.archived);

  const existing = await resolveRouteChannel(c, channelId);
  if (!existing) return c.json({ error: 'Channel not found' }, 404);
  if (existing.kind === 'dm') {
    return c.json({ error: 'Direct messages cannot be archived; use hide instead' }, 400);
  }
  if (existing.createdByUserId && existing.createdByUserId !== userId) {
    return c.json({ error: 'Only the channel creator can archive or unarchive this channel' }, 403);
  }

  const [updated] = await db
    .update(channels)
    .set({ archived, ...(!archived && existing.ttlSeconds ? { expiresAt: new Date(Date.now() + existing.ttlSeconds * 1000) } : {}) })
    .where(eq(channels.id, channelId))
    .returning();

  const dto = channelInfo(updated);
  void broadcastChannel({ type: 'channel.updated', payload: dto }, updated).catch((err) => {
    console.error('[Server] Broadcast channel archive failed:', err);
  });
  return c.json({ channel: dto });
});

app.delete('/api/channels/:channelId', async (c) => {
  const channelId = c.req.param('channelId');
  const userId = getRequestUserId(c, c.req.query('userId'));

  const existing = await resolveRouteChannel(c, channelId);
  if (!existing) return c.json({ error: 'Channel not found' }, 404);
  if (existing.kind === 'dm') {
    return c.json({ error: 'Direct messages cannot be deleted; use hide instead' }, 400);
  }
  if (existing.createdByUserId && existing.createdByUserId !== userId) {
    return c.json({ error: 'Only the channel creator can delete this channel' }, 403);
  }

  const recipients = await channelRecipients(existing);
  await db.delete(channels).where(eq(channels.id, channelId));
  sendChannelEvent({ type: 'channel.deleted', payload: { id: channelId } }, recipients);
  return c.json({ ok: true, id: channelId });
});

app.post('/api/sidebar-groups', async (c) => {
  const body = await c.req.json<{ userId?: string; name?: string }>();
  const userId = getRequestUserId(c, body.userId);
  const name = (body.name || '').trim().slice(0, 60);
  if (!name) return c.json({ error: 'Group name required' }, 400);
  const [created] = await db
    .insert(sidebarGroups)
    .values({ userId, name })
    .returning();
  return c.json({ group: { id: created.id, name: created.name } }, 201);
});

app.patch('/api/sidebar-groups/:groupId', async (c) => {
  const groupId = c.req.param('groupId');
  const body = await c.req.json<{ userId?: string; name?: string }>();
  const userId = getRequestUserId(c, body.userId);
  const name = (body.name || '').trim().slice(0, 60);
  if (!name) return c.json({ error: 'Group name required' }, 400);
  const [updated] = await db
    .update(sidebarGroups)
    .set({ name })
    .where(and(eq(sidebarGroups.id, groupId), eq(sidebarGroups.userId, userId)))
    .returning();
  if (!updated) return c.json({ error: 'Group not found' }, 404);
  return c.json({ group: { id: updated.id, name: updated.name } });
});

app.delete('/api/sidebar-groups/:groupId', async (c) => {
  const groupId = c.req.param('groupId');
  const userId = getRequestUserId(c, c.req.query('userId'));
  await db
    .update(channelReads)
    .set({ groupId: null })
    .where(and(eq(channelReads.userId, userId), eq(channelReads.groupId, groupId)));
  await db
    .delete(sidebarGroups)
    .where(and(eq(sidebarGroups.id, groupId), eq(sidebarGroups.userId, userId)));
  return c.json({ ok: true, id: groupId });
});

app.post('/api/channels', async (c) => {
  const body = await c.req.json<{ name?: string; topic?: string; userId?: string; visibility?: string; ttlSeconds?: number }>();
  const cleanName = (body.name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
  if (!cleanName) return c.json({ error: 'Channel name required' }, 400);

  const visibility = body.visibility ?? 'public';
  if (!['public', 'private'].includes(visibility)) return c.json({ error: 'Invalid channel visibility' }, 400);
  const ttlSeconds = body.ttlSeconds;
  if (ttlSeconds != null && ![1800, 3600, 21600, 43200, 86400, 259200, 604800, 1209600, 2592000].includes(ttlSeconds)) {
    return c.json({ error: 'Invalid temporary channel duration' }, 400);
  }
  const userId = getRequestUserId(c, body.userId);
  if (visibility === 'private' && !(await hasWorkspaceAccess(userId, c.get('authOrgId')))) {
    return c.json({ error: 'Select a community to create a private channel' }, 403);
  }
  let created: typeof channels.$inferSelect;
  try {
    created = await db.transaction(async tx => {
      const [row] = await tx.insert(channels).values({
        name: cleanName,
        topic: body.topic?.trim() || '',
        kind: 'channel',
        visibility, ttlSeconds,
        expiresAt: ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000) : null,
        organizationId: c.get('authOrgId'),
        createdByUserId: userId,
      }).returning();
      if (visibility === 'private') await tx.insert(channelMembers).values({ channelId: row.id, userId });
      return row;
    });
  } catch (err) {
    const pgCode =
      (err as { code?: string; cause?: { code?: string } })?.code ||
      (err as { cause?: { code?: string } })?.cause?.code;
    if (pgCode === '23505') {
      const [existing] = await db
        .select({ archived: channels.archived }).from(channels)
        .where(and(eq(channels.name, cleanName), channelAccessCondition(userId),
          c.get('authOrgId') ? eq(channels.organizationId, c.get('authOrgId')!) : isNull(channels.organizationId)));
      return c.json(
        {
          error: existing?.archived
            ? `频道「${cleanName}」已存在（位于已归档频道中）`
            : `频道「${cleanName}」已存在`,
        },
        409
      );
    }
    throw err;
  }

  const dto = { ...channelMetadata(created), unreadCount: 0, lastMessageAt: null };
  await broadcastChannel({ type: 'channel.created', payload: dto }, created);
  return c.json({ channel: dto }, 201);
});

app.patch('/api/channels/:channelId/settings', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{
    userId?: string;
    name?: string;
    topic?: string;
    replyMode?: string;
  }>();
  const existing = await resolveRouteChannel(c, channelId);
  if (!existing) return c.json({ error: 'Channel not found' }, 404);
  if (
    body.replyMode !== undefined &&
    !(REPLY_MODES as readonly string[]).includes(body.replyMode)
  ) {
    return c.json(
      { error: `replyMode must be one of ${REPLY_MODES.join(', ')}` },
      400
    );
  }

  const updates: Partial<typeof channels.$inferInsert> = {};
  if (body.name !== undefined) {
    const cleanName = existing.soloAgentId ? body.name.trim() : body.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
    if (!cleanName) return c.json({ error: 'Channel name required' }, 400);
    if (existing.soloAgentId) updates.soloTitle = cleanName;
    else updates.name = cleanName;
  }
  if (body.topic !== undefined) {
    updates.topic = body.topic.trim().slice(0, 280);
  }
  if (body.replyMode !== undefined) {
    updates.replyMode = body.replyMode;
  }

  let updated = existing;
  if (Object.keys(updates).length > 0) {
    try {
      const [row] = await db
        .update(channels)
        .set(updates)
        .where(eq(channels.id, channelId))
        .returning();
      if (row) updated = row;
    } catch {
      return c.json({ error: 'Channel name already exists' }, 409);
    }
  }

  const dto = channelInfo(updated);
  void broadcastChannel({ type: 'channel.updated', payload: dto }, updated).catch((err) => {
    console.error('[Server] Broadcast channel settings failed:', err);
  });
  return c.json({ channel: dto });
});

function requiresAgentMembership(channel: Pick<ChannelRow, 'kind' | 'visibility'>) {
  return AUTH_REQUIRED || channel.kind === 'dm' || channel.visibility === 'private';
}

async function gatewayRequiresMembership(channelId: string) {
  if (AUTH_REQUIRED) return true;
  const [channel] = await db.select({ kind: channels.kind, visibility: channels.visibility })
    .from(channels).where(eq(channels.id, channelId));
  return !channel || requiresAgentMembership(channel);
}

async function isBotChannelMember(channelId: string, botId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: channelMembers.id })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, botId)))
    .limit(1);
  return Boolean(row);
}

/** Explicit outbound endpoint for Bots / automated tasks to post into main timeline or a Thread */
app.post('/api/bot/messages', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const body = await c.req.json<{
    standalone?: boolean;
    botId?: string;
    channelId?: string;
    channelName?: string;
    content?: string;
    threadId?: string | null;
    replyToId?: string | null;
    messageId?: string | null;
    attachments?: MessageAttachment[];
    botmuxSessionId?: string;
    adapterMeta?: Record<string, unknown>;
  }>();

  const rawBotRef = body.botId?.trim() || (botAuth.method === 'bot-key' ? botAuth.botUserId : undefined);
  const rawChannelId = body.channelId?.trim();
  const rawChannelName = body.channelName?.trim().replace(/^#/, '');
  const trimmed = (body.content || '').trim();
  const hasFiles = Array.isArray(body.attachments) && body.attachments.length > 0;

  if (!rawBotRef || (!rawChannelId && !rawChannelName)) {
    return c.json({ error: 'botId and channelId (or channelName) are required' }, 400);
  }
  if (!trimmed && !hasFiles) {
    return c.json({ error: 'content or attachments required' }, 400);
  }

  let knownAgents = await dispatcher.listAgents();
  if (knownAgents.length === 0 && botmuxAdapter.isEnabled()) {
    await dispatcher.syncBotmuxAgents();
    knownAgents = await dispatcher.listAgents();
  }
  const matchedAgent = knownAgents.find(
    (a) =>
      a.id === rawBotRef ||
      a.externalId === rawBotRef ||
      a.name.toLowerCase() === rawBotRef.toLowerCase() ||
      a.defaultName.toLowerCase() === rawBotRef.toLowerCase()
  );
  const botId = matchedAgent?.id || rawBotRef;
  if (botAuth.method === 'bot-key' && botAuth.botUserId && botId !== botAuth.botUserId) {
    return c.json({ error: 'Forbidden: bot key does not match botId' }, 403);
  }

  const [channelRow] = rawChannelId
    ? await db.select().from(channels).where(eq(channels.id, rawChannelId))
    : await db.select().from(channels).where(eq(channels.name, rawChannelName!));
  if (!channelRow) {
    return c.json({ error: 'Channel not found' }, 404);
  }
  if (channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now())) {
    return c.json({ error: 'Channel is archived' }, 400);
  }
  if ((botAuth.method === 'bot-key' || channelRow.visibility === 'private') && !(await isBotChannelMember(channelRow.id, botId))) {
    return c.json({ error: 'Forbidden: agent is not a member of this channel' }, 403);
  }

  const resolvedThreadId = body.threadId ? body.threadId.trim() : null;
  const resolvedReplyToId = resolvedThreadId && body.replyToId ? body.replyToId.trim() : null;
  const requestedMessageId = body.messageId ? body.messageId.trim() : null;
  const requestedSessionId = body.botmuxSessionId ? body.botmuxSessionId.trim() : null;

  // If this outbound message corresponds to an active running placeholder for this bot/channel,
  // settle that placeholder in place so we never leave an orphaned "执行中" card or duplicate reply.
  const placeholderConditions = [
    eq(messages.channelId, channelRow.id),
    eq(messages.senderAgentId, botId),
    isNull(messages.deletedAt),
    sql`${messages.card}->>'status' = 'running'`,
  ];
  if (requestedMessageId) {
    placeholderConditions.push(eq(messages.id, requestedMessageId));
  } else {
    if (requestedSessionId) {
      placeholderConditions.push(eq(messages.botmuxSessionId, requestedSessionId));
    }
    if (resolvedThreadId) {
      placeholderConditions.push(eq(messages.threadId, resolvedThreadId));
    } else {
      placeholderConditions.push(isNull(messages.threadId));
    }
  }

  const [pendingPlaceholder] = body.standalone === true ? [] : await db
    .select()
    .from(messages)
    .where(and(...placeholderConditions))
    .orderBy(desc(messages.createdAt))
    .limit(1);

  if (pendingPlaceholder) {
    const settledProgress = finalizeProgressSnapshot(pendingPlaceholder.card?.progress, 'completed');
    const finishedAt = Date.now();
    const startedAt = pendingPlaceholder.card?.startedAt ?? pendingPlaceholder.createdAt.getTime();
    const [settled] = await db
      .update(messages)
      .set({
        content: trimmed,
        attachments: hasFiles ? body.attachments! : pendingPlaceholder.attachments,
        botmuxSessionId: body.botmuxSessionId || pendingPlaceholder.botmuxSessionId,
        adapterMeta: mergeAgentMentionHop(body.adapterMeta, pendingPlaceholder.adapterMeta),
        updatedAt: new Date(),
        card: {
          title: pendingPlaceholder.card?.title || matchedAgent?.name || botId,
          status: 'completed',
          ...(pendingPlaceholder.card?.parallel ? { parallel: true } : {}),
          ...(pendingPlaceholder.card?.triggerMessageId ? { triggerMessageId: pendingPlaceholder.card.triggerMessageId } : {}),
          startedAt,
          finishedAt,
          summary: 'Agent turn completed (outbound reply)',
          ...(settledProgress ? { progress: settledProgress } : {}),
        },
      })
      .where(and(eq(messages.id, pendingPlaceholder.id), sql`${messages.card}->>'status' = 'running'`))
      .returning();

    if (settled) {
      const reactions = (await getReactionsForMessages([settled.id])).get(settled.id) || [];
      const dto = { ...formatMessageRow(settled, 0, reactions), justCompleted: true };
      queueMobileNotifications(channelRow, settled);
      await broadcastChannel({ type: 'message.updated', payload: dto }, channelRow);
      await settleTurnReaction({
        triggerMessageId: pendingPlaceholder.card?.triggerMessageId,
        channel: channelRow,
        botId,
        status: 'completed',
        useAsyncPush: false,
      });
      queueAgentMentionDispatch(settled, channelRow);
      return c.json({ message: dto, settledPlaceholder: true }, 200);
    }
  }

  let standaloneAdapterMeta = body.adapterMeta ?? null;
  if (getAgentMentionHop(standaloneAdapterMeta) === 0) {
    const [activeTurn] = await db
      .select({ adapterMeta: messages.adapterMeta })
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelRow.id),
          eq(messages.senderAgentId, botId),
          isNull(messages.deletedAt),
          sql`${messages.card}->>'status' = 'running'`,
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    const [latestInScope] = await db
      .select({ senderAgentId: messages.senderAgentId, adapterMeta: messages.adapterMeta })
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelRow.id),
          resolvedThreadId ? eq(messages.threadId, resolvedThreadId) : isNull(messages.threadId),
          isNull(messages.deletedAt),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    const inheritedHop = Math.max(
      getAgentMentionHop(activeTurn?.adapterMeta),
      latestInScope?.senderAgentId ? getAgentMentionHop(latestInScope.adapterMeta) : 0,
    );
    if (inheritedHop > 0) {
      standaloneAdapterMeta = mergeAgentMentionHop(standaloneAdapterMeta, null, inheritedHop);
    }
  }

  const [saved] = await db
    .insert(messages)
    .values({
      channelId: channelRow.id,
      threadId: resolvedThreadId,
      replyToId: resolvedReplyToId,
      senderAgentId: botId,
      content: trimmed,
      attachments: hasFiles ? body.attachments! : null,
      botmuxSessionId: body.botmuxSessionId || null,
      adapterMeta: standaloneAdapterMeta,
    })
    .returning();

  const dto = formatMessageRow(saved);
  queueMobileNotifications(channelRow, saved);
  await broadcastChannel({ type: 'message.created', payload: dto }, channelRow);
  queueAgentMentionDispatch(saved, channelRow);
  return c.json({ message: dto }, 201);
});

/** Fixed-contract progress endpoint for external adapters / runners to push live tool steps */
app.post('/api/bot/messages/:messageId/progress', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const messageId = c.req.param('messageId')?.trim();
  if (!messageId) return c.json({ error: 'messageId is required' }, 400);

  const body = await c.req.json<{ progress?: unknown } & Record<string, unknown>>().catch(() => null);
  const rawProgress = body && 'progress' in body ? body.progress : body;
  const normalized = normalizeProgressSnapshot(rawProgress);
  if (!normalized) {
    return c.json({ error: 'Invalid progress payload: expected { activeLabel?, toolCount, steps[] }' }, 400);
  }

  const activeTurn = activeWorkingTurns.get(messageId);
  if (activeTurn) {
    if (botAuth.method === 'bot-key' && (activeTurn.botId !== botAuth.botUserId ||
        !(await isBotChannelMember(activeTurn.channelId, activeTurn.botId)))) {
      return c.json({ error: 'Forbidden: message belongs to another agent' }, 403);
    }
    const working = await applyActiveTurnProgress(activeTurn, normalized);
    return c.json({ ok: true, updated: Boolean(working), working });
  }

  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
    .limit(1);

  if (!row) return c.json({ error: 'Message not found' }, 404);
  if (!row.senderAgentId) {
    return c.json({ error: 'Forbidden: bots cannot update human messages' }, 403);
  }
  if (botAuth.method === 'bot-key' && (row.senderAgentId !== botAuth.botUserId ||
      !(await isBotChannelMember(row.channelId, row.senderAgentId)))) {
    return c.json({ error: 'Forbidden: message belongs to another agent' }, 403);
  }
  if (!row.card || row.card.status !== 'running') {
    return c.json({ error: 'Message is not in running state' }, 409);
  }

  const updated = await applyMessageProgress(row, normalized);
  const effective = updated ?? row;
  const reactions = (await getReactionsForMessages([effective.id])).get(effective.id) || [];
  return c.json({
    ok: true,
    updated: Boolean(updated),
    message: formatMessageRow(effective, 0, reactions),
  });
});

async function findBotTurnMessage(messageId: string) {
  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
    .limit(1);
  return row;
}

async function settleBotTurn(
  row: typeof messages.$inferSelect,
  { content, status, adapterMeta, attachments }: BotTurnCompletion,
  options?: { requireChannelMembership: boolean },
) {
  if (!row.senderAgentId || row.card?.status !== 'running') return;
  const trimmed = content.trim();
  const silent = status === 'completed' && !trimmed && !attachments?.length;
  const progress = finalizeProgressSnapshot(row.card.progress, status === 'completed' ? 'completed' : 'failed');
  const finishedAt = Date.now();
  const membershipCondition = options?.requireChannelMembership ? sql`exists (
    select 1 from ${channelMembers}
    where ${channelMembers.channelId} = ${row.channelId}
      and ${channelMembers.agentId} = ${row.senderAgentId}
  )` : undefined;

  let settled: typeof messages.$inferSelect | undefined;
  if (silent) {
    const [deleted] = await db
      .update(messages)
      .set({ deletedAt: new Date(finishedAt), updatedAt: new Date(finishedAt) })
      .where(and(
        eq(messages.id, row.id),
        eq(messages.senderAgentId, row.senderAgentId),
        isNull(messages.deletedAt),
        sql`${messages.card}->>'status' = 'running'`,
        membershipCondition,
      ))
      .returning();
    if (!deleted) return;
    await gatewayAdapter.removeTurnPermissions(deleted.id);
    await broadcastChannel(
      {
        type: 'message.deleted',
        payload: {
          id: deleted.id,
          channelId: deleted.channelId,
          threadId: deleted.threadId || undefined,
        },
      },
      deleted.channelId,
    );
    await settleTurnReaction({
      triggerMessageId: row.card.triggerMessageId,
      channel: deleted.channelId,
      botId: deleted.senderAgentId!,
      status,
      useAsyncPush: false,
    });
    settled = deleted;
  } else {
    const [updated] = await db
      .update(messages)
      .set({
        content: trimmed || (status === 'completed' ? '' : `Agent turn ${status}`),
        adapterMeta: mergeAgentMentionHop(adapterMeta, row.adapterMeta),
        ...(attachments ? { attachments } : {}),
        updatedAt: new Date(finishedAt),
        card: {
          title: row.card.title || row.senderAgentId,
          status,
          ...(row.card.parallel ? { parallel: true } : {}),
          ...(row.card.triggerMessageId ? { triggerMessageId: row.card.triggerMessageId } : {}),
          startedAt: row.card.startedAt ?? row.createdAt.getTime(),
          finishedAt,
          summary: status === 'completed' ? 'Agent turn completed (gateway)' : content || status,
          ...(progress ? { progress } : {}),
        },
      })
      .where(and(
        eq(messages.id, row.id),
        eq(messages.senderAgentId, row.senderAgentId),
        isNull(messages.deletedAt),
        sql`${messages.card}->>'status' = 'running'`,
        membershipCondition,
      ))
      .returning();
    if (!updated) return;
    await gatewayAdapter.removeTurnPermissions(updated.id);

    const reactions = (await getReactionsForMessages([updated.id])).get(updated.id) || [];
    const message = { ...formatMessageRow(updated, 0, reactions), justCompleted: true };
    await broadcastChannel({ type: 'message.updated', payload: message }, updated.channelId);
    await settleTurnReaction({
      triggerMessageId: row.card.triggerMessageId,
      channel: updated.channelId,
      botId: updated.senderAgentId!,
      status,
      useAsyncPush: false,
    });
    settled = updated;
  }

  // Clean up any earlier still-running placeholders from the same bot in this conversation
  // (e.g. consecutive messages merged into one turn) so no zombie "思考中" bubble remains.
  if (status === 'completed' && settled.senderAgentId) {
    const stalePlaceholders = await db
      .update(messages)
      .set({ deletedAt: new Date(finishedAt), updatedAt: new Date(finishedAt) })
      .where(and(
        eq(messages.channelId, settled.channelId),
        settled.threadId ? eq(messages.threadId, settled.threadId) : isNull(messages.threadId),
        eq(messages.senderAgentId, settled.senderAgentId),
        sql`${messages.id} <> ${settled.id}`,
        sql`${messages.createdAt} <= ${settled.createdAt}`,
        isNull(messages.deletedAt),
        sql`${messages.card}->>'status' = 'running'`,
      ))
      .returning();
    for (const stale of stalePlaceholders) {
      await gatewayAdapter.removeTurnPermissions(stale.id);
      await broadcastChannel(
        {
          type: 'message.deleted',
          payload: {
            id: stale.id,
            channelId: stale.channelId,
            threadId: stale.threadId || undefined,
          },
        },
        stale.channelId,
      );
      await settleTurnReaction({
        triggerMessageId: stale.card?.triggerMessageId,
        channel: stale.channelId,
        botId: stale.senderAgentId!,
        status,
        useAsyncPush: false,
      });
    }
  }

  if (silent) return null;
  if (status === 'completed') {
    queueAgentMentionDispatch(settled);
  }
  const reactions = (await getReactionsForMessages([settled.id])).get(settled.id) || [];
  return { ...formatMessageRow(settled, 0, reactions), justCompleted: true };
}

app.post('/api/bot/messages/:messageId/complete', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const messageId = c.req.param('messageId');
  if (!MESSAGE_ID_PATTERN.test(messageId)) return c.json({ error: 'Invalid message ID' }, 400);

  const body = await c.req.json<{ content?: unknown; status?: unknown; adapterMeta?: unknown; attachments?: MessageAttachment[] }>().catch(() => null);
  const status = BOT_TURN_TERMINAL_STATUSES.find((value) => value === body?.status);
  if (!status || typeof body?.content !== 'string') {
    return c.json({ error: 'Expected content and a terminal turn status' }, 400);
  }
  if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > 16 ||
      !body.attachments.every(a => a && typeof a.id === 'string' && typeof a.name === 'string' &&
        typeof a.mimeType === 'string' && Number.isSafeInteger(a.size) && a.size >= 0 &&
        typeof a.url === 'string' && (/^https?:\/\//i.test(a.url) || a.url.startsWith('/api/uploads/'))))) {
    return c.json({ error: 'Invalid attachments' }, 400);
  }
  const { content, adapterMeta } = body;
  if (adapterMeta !== undefined && (!adapterMeta || typeof adapterMeta !== 'object' || Array.isArray(adapterMeta))) {
    return c.json({ error: 'adapterMeta must be an object' }, 400);
  }

  const requireChannelMembership = botAuth.method === 'bot-key';
  const activeTurn = await findAsyncTurn(messageId, true);
  if (activeTurn) {
    if (requireChannelMembership && activeTurn.botId !== botAuth.botUserId) {
      return c.json({ error: 'Forbidden: message belongs to another agent' }, 403);
    }
    const outcome = await completeActiveWorkingTurn(activeTurn, {
      content,
      status,
      attachments: body.attachments,
      adapterMeta: adapterMeta as Record<string, unknown> | undefined,
    }, { requireChannelMembership });
    if ('forbidden' in outcome) {
      return c.json({ error: 'Forbidden: agent is not a member of this channel' }, 403);
    }
    return c.json({ ok: true, settled: outcome.settled, message: outcome.message });
  }

  const row = await findBotTurnMessage(messageId);
  if (!row) return c.json({ error: 'Message not found' }, 404);
  if (!row.senderAgentId) return c.json({ error: 'Forbidden: bots cannot update human messages' }, 403);
  if (requireChannelMembership && row.senderAgentId !== botAuth.botUserId) {
    return c.json({ error: 'Forbidden: message belongs to another agent' }, 403);
  }

  const message = await settleBotTurn(row, {
    content,
    status,
    attachments: body.attachments,
    adapterMeta: adapterMeta as Record<string, unknown> | undefined,
  }, { requireChannelMembership });
  if (message) return c.json({ ok: true, settled: true, message });

  // Match the exact placeholder even after an earlier attempt already settled it.
  const effective = row.card?.status === 'running' ? await findBotTurnMessage(messageId) : row;
  if (!effective) return c.json({ error: 'Message not found' }, 404);
  if (requireChannelMembership && !(await isBotChannelMember(row.channelId, row.senderAgentId))) {
    return c.json({ error: 'Forbidden: agent is not a member of this channel' }, 403);
  }
  if (!BOT_TURN_TERMINAL_STATUSES.some((value) => value === effective.card?.status)) {
    return c.json({ error: 'Message is not an active or settled turn' }, 409);
  }
  const reactions = (await getReactionsForMessages([effective.id])).get(effective.id) || [];
  return c.json({ ok: true, settled: false, message: formatMessageRow(effective, 0, reactions) });
});

/** Standard Bot Protocol: update a bot message / turn card status, content, progress, or adapterMeta. */
app.patch('/api/bot/messages/:messageId', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const messageId = c.req.param('messageId')?.trim();
  if (!messageId) return c.json({ error: 'messageId is required' }, 400);

  const body = await c.req.json<{
    content?: string;
    status?: MessageCardData['status'];
    summary?: string;
    progress?: unknown;
    adapterMeta?: Record<string, unknown>;
    attachments?: MessageAttachment[];
  }>().catch(() => null);
  if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
    .limit(1);
  if (!row) return c.json({ error: 'Message not found' }, 404);
  if (!row.senderAgentId) {
    return c.json({ error: 'Forbidden: bots cannot update human messages' }, 403);
  }
  if (botAuth.method === 'bot-key' && (row.senderAgentId !== botAuth.botUserId ||
      !(await isBotChannelMember(row.channelId, row.senderAgentId)))) {
    return c.json({ error: 'Forbidden: message belongs to another agent' }, 403);
  }

  const nextStatus = body.status ?? row.card?.status ?? 'running';
  const normalizedProgress = body.progress ? normalizeProgressSnapshot(body.progress) : undefined;
  const isTerminal =
    nextStatus === 'completed' ||
    nextStatus === 'failed' ||
    nextStatus === 'interrupted' ||
    nextStatus === 'timeout' ||
    nextStatus === 'dispatch_failed';
  const effectiveProgress = isTerminal
    ? finalizeProgressSnapshot(
        normalizedProgress ?? row.card?.progress,
        nextStatus === 'completed' ? 'completed' : 'failed',
      )
    : (normalizedProgress ?? row.card?.progress);

  const nextCard: MessageCardData | null = row.card
    ? {
        ...row.card,
        status: nextStatus,
        ...(body.summary !== undefined ? { summary: body.summary } : {}),
        ...(isTerminal ? { finishedAt: row.card.finishedAt ?? Date.now() } : {}),
        ...(effectiveProgress ? { progress: effectiveProgress } : {}),
      }
    : null;

  const transitioningCardToCompleted = Boolean(
    row.card && row.card.status !== 'completed' && nextStatus === 'completed',
  );

  const [updated] = await db
    .update(messages)
    .set({
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.attachments !== undefined ? { attachments: body.attachments } : {}),
      ...(body.adapterMeta !== undefined
        ? { adapterMeta: mergeAgentMentionHop(body.adapterMeta, row.adapterMeta) }
        : {}),
      ...(nextCard ? { card: nextCard } : {}),
      updatedAt: new Date(),
    })
    .where(
      transitioningCardToCompleted
        ? and(eq(messages.id, messageId), sql`coalesce(${messages.card}->>'status', '') != 'completed'`)
        : eq(messages.id, messageId),
    )
    .returning();

  if (!updated) {
    if (transitioningCardToCompleted) {
      const latest = await findBotTurnMessage(messageId);
      if (latest) {
        const reactions = (await getReactionsForMessages([latest.id])).get(latest.id) || [];
        return c.json({ ok: true, message: formatMessageRow(latest, 0, reactions) });
      }
    }
    return c.json({ error: 'Message update failed' }, 500);
  }
  const reactions = (await getReactionsForMessages([updated.id])).get(updated.id) || [];
  const dto = {
    ...formatMessageRow(updated, 0, reactions),
    ...(isTerminal ? { justCompleted: true } : {}),
  };
  await broadcastChannel({ type: 'message.updated', payload: dto }, updated.channelId);
  if (row.card?.status === 'running' && isTerminal && updated.senderAgentId) {
    await settleTurnReaction({
      triggerMessageId: row.card.triggerMessageId,
      channel: updated.channelId,
      botId: updated.senderAgentId,
      status: nextStatus,
      useAsyncPush: false,
    });
  }
  if (transitioningCardToCompleted) {
    queueAgentMentionDispatch(updated);
  }
  return c.json({ ok: true, message: dto });
});

/** Standard Bot Protocol: allow bots to add, remove, or toggle reactions on a message. */
app.post('/api/bot/messages/:messageId/reactions', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const messageId = c.req.param('messageId')?.trim();
  if (!messageId || !MESSAGE_ID_PATTERN.test(messageId)) {
    return c.json({ error: 'Invalid message ID' }, 400);
  }

  const body = await c.req
    .json<{ botId?: string; emoji?: string; action?: 'toggle' | 'add' | 'remove' }>()
    .catch(() => null);
  const emoji = typeof body?.emoji === 'string' ? body.emoji.trim() : '';
  if (!emoji || emoji.length > 64) {
    return c.json({ error: 'Emoji required' }, 400);
  }
  const action = body?.action ?? 'toggle';
  if (action !== 'toggle' && action !== 'add' && action !== 'remove') {
    return c.json({ error: 'action must be toggle, add, or remove' }, 400);
  }

  const rawBotRef = typeof body?.botId === 'string' ? body.botId.trim() : '';
  let botId = '';
  if (botAuth.method === 'bot-key') {
    if (!botAuth.botUserId) return c.json({ error: 'Unauthorized' }, 401);
    if (rawBotRef && rawBotRef !== botAuth.botUserId) {
      return c.json({ error: 'Forbidden: bot key does not match botId' }, 403);
    }
    botId = botAuth.botUserId;
  } else {
    if (!rawBotRef) {
      return c.json({ error: 'botId is required' }, 400);
    }
    const knownAgents = await dispatcher.listAgents();
    const matchedAgent = knownAgents.find(
      (a) =>
        a.id === rawBotRef ||
        a.externalId === rawBotRef ||
        a.name.toLowerCase() === rawBotRef.toLowerCase() ||
        a.defaultName.toLowerCase() === rawBotRef.toLowerCase(),
    );
    botId = matchedAgent?.id || rawBotRef;
  }

  const [found] = await db
    .select({ id: messages.id, ch: channels })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
    .limit(1);
  if (!found) return c.json({ error: 'Message not found' }, 404);
  const { ch } = found;
  if (
    (botAuth.method === 'bot-key' || ch.visibility === 'private') &&
    !(await isBotChannelMember(ch.id, botId))
  ) {
    return c.json({ error: 'Forbidden: agent is not a member of this channel' }, 403);
  }

  if (action === 'add') {
    await db
      .insert(messageReactions)
      .values({ messageId, userId: botId, emoji })
      .onConflictDoNothing();
  } else if (action === 'remove') {
    await db
      .delete(messageReactions)
      .where(
        and(
          eq(messageReactions.messageId, messageId),
          eq(messageReactions.userId, botId),
          eq(messageReactions.emoji, emoji),
        ),
      );
  } else {
    await db.execute(sql`
      WITH deleted AS (
        DELETE FROM ${messageReactions}
        WHERE ${messageReactions.messageId} = ${messageId}
          AND ${messageReactions.userId} = ${botId}
          AND ${messageReactions.emoji} = ${emoji}
        RETURNING ${messageReactions.emoji}
      )
      INSERT INTO ${messageReactions} (message_id, user_id, emoji)
      SELECT ${messageId}, ${botId}, ${emoji}
      WHERE NOT EXISTS (SELECT 1 FROM deleted)
      ON CONFLICT DO NOTHING
    `);
  }

  const reactions = (await getReactionsForMessages([messageId])).get(messageId) || [];
  void broadcastChannel({ type: 'reaction.updated', payload: { messageId, reactions } }, ch).catch((err) => {
    console.error('[Server] Broadcast bot reaction update failed:', err);
  });
  return c.json({ ok: true, messageId, reactions });
});

/** Standard Bot Protocol: register or sync one or more external agents into BubAI's persistent registry. */
app.post('/api/bot/agents/register', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const body = await c.req.json<{
    agents?: AgentRegistrationInput[];
    agent?: AgentRegistrationInput;
  } & Partial<AgentRegistrationInput>>().catch(() => null);
  if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

  const list: AgentRegistrationInput[] = Array.isArray(body.agents)
    ? body.agents
    : body.agent
      ? [body.agent]
      : body.agentId
        ? [body as AgentRegistrationInput]
        : [];
  if (list.length === 0) {
    return c.json({ error: 'agents[] or agentId is required' }, 400);
  }

  // Non-server bot keys can only register themselves
  const isServerKey = botAuth.method !== 'bot-key';
  const filtered =
    !isServerKey && botAuth.botUserId
      ? list.filter((a) => a.agentId === botAuth.botUserId)
      : list;

  await dispatcher.upsertAgents(
    filtered.map((a) => ({
      ...a,
      adapterType: a.adapterType ?? (a.webhookUrl ? 'webhook' : 'gateway'),
    })),
  );
  await broadcastPresenceUpdated();
  return c.json({ ok: true, registered: filtered.map((a) => a.agentId) });
});

/** Standard Bot Protocol: HTTP heartbeat / presence update for external bots. */
app.post('/api/bot/heartbeat', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const body = await c.req.json<{
    agentId?: string;
    status?: 'online' | 'offline';
    capabilities?: string[];
    ttlMs?: number;
  }>().catch(() => null);
  const agentId = body?.agentId?.trim() || botAuth.botUserId;
  if (!agentId) return c.json({ error: 'agentId is required' }, 400);
  if (botAuth.method === 'bot-key' && botAuth.botUserId && agentId !== botAuth.botUserId) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  await dispatcher.recordHeartbeat(agentId, {
    status: body?.status,
    capabilities: body?.capabilities,
    ttlMs: body?.ttlMs,
  });
  await broadcastPresenceUpdated();
  return c.json({ ok: true, agentId, status: body?.status ?? 'online' });
});

/** Standard Bot Protocol: allow external agents to fetch channel/thread history on demand. */
app.get('/api/bot/channels/:channelId/messages', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const channelId = c.req.param('channelId');
  const requestedBotId = c.req.query('botId')?.trim() || botAuth.botUserId;
  const [channel] = await db.select().from(channels).where(eq(channels.id, channelId)).limit(1);
  if (!channel) return c.json({ error: 'Channel not found' }, 404);
  const botId = botAuth.method === 'bot-key' ? botAuth.botUserId : requestedBotId;
  if (botAuth.method === 'bot-key' || channel.visibility === 'private' || (AUTH_REQUIRED && botId)) {
    if (!botId || !(await isBotChannelMember(channelId, botId))) {
      return c.json({ error: 'Forbidden: agent is not a member of this channel' }, 403);
    }
  }
  const threadId = c.req.query('threadId')?.trim() || null;
  const limit = Math.min(Math.max(Number(c.req.query('limit') || 30), 1), 100);

  const conditions = [eq(messages.channelId, channelId), isNull(messages.deletedAt)];
  if (threadId) {
    conditions.push(eq(messages.threadId, threadId));
  } else {
    conditions.push(isNull(messages.threadId));
  }

  const rows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.createdAt))
    .limit(limit);

  return c.json({
    channelId,
    threadId,
    messages: rows.reverse().map((r) => formatMessageRow(r)),
  });
});

// Use a separate endpoint so older servers cannot silently publish a local tool approval as an ordinary ask.
app.post('/api/bot/messages/:messageId/permission-asks', async (c) => {
  const bot = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, true);
  if (!bot.ok) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('messageId');
  const body = await c.req.json<{ askId?: string; question?: string; expiresAt?: number }>().catch(() => null);
  if (!MESSAGE_ID_PATTERN.test(id) || !body?.askId || !MESSAGE_ID_PATTERN.test(body.askId) ||
      typeof body.question !== 'string' || !body.question.trim() || body.question.length > 32_768 ||
      typeof body.expiresAt !== 'number' || !Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now()) {
    return c.json({ error: 'Invalid permission request' }, 400);
  }
  const [turn] = await toolPermissionTurns(db, [id]);
  if (!turn) return c.json({ error: 'Active turn not found' }, 404);
  if (bot.method === 'bot-key' && (bot.botUserId !== turn.agentId || !await isBotChannelMember(turn.channelId, turn.agentId))) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  if (!turn.ownerId || !turn.organizationId || !await isOrgMember(turn.ownerId, turn.organizationId) ||
      !(await toolPermissionTurns(db, [id], turn.ownerId, turn.organizationId)).length) {
    return c.json({ error: 'The local agent owner must have access to this conversation' }, 403);
  }
  if (!gatewayAdapter.isAgentOnline(turn.agentId)) return c.json({ error: 'Agent disconnected' }, 409);
  if (gatewayAdapter.hasNativeAsk(body.askId)) return c.json({ error: 'Ask already exists' }, 409);
  const ask = await gatewayAdapter.createNativeAsk({
    askId: body.askId, sessionId: id, larkAppId: turn.agentId, botName: turn.title?.title,
    permissionOwnerId: turn.ownerId, channelId: turn.channelId, threadId: turn.threadId ?? undefined,
    questions: [{ question: body.question, options: [
      { key: 'reject', label: '拒绝' }, { key: 'allow_once', label: '仅允许这一次' },
    ] }],
  }, body.expiresAt);
  return c.json({ ask }, 201);
});

/** Standard Bot Protocol: create a native interactive ask/approval prompt from any external agent. */
app.post('/api/bot/asks', async (c) => {
  const botAuth = await verifyBotRequest(auth, c.req.raw.headers, BUZZ_BOT_TOKEN, null, AUTH_REQUIRED);
  if (!botAuth.ok) return c.json({ error: 'Unauthorized' }, 401);

  const body = await c.req.json<{
    askId?: string;
    expiresAt?: number;
    agentId?: string;
    botName?: string;
    sessionId?: string;
    title?: string;
    prompt?: string;
    questions?: Array<{
      question?: string;
      header?: string;
      multiSelect?: boolean;
      options?: Array<{ key: string; label: string; description?: string }>;
    }>;
  }>().catch(() => null);
  const agentId = body?.agentId?.trim() || botAuth.botUserId;
  if (!agentId) return c.json({ error: 'agentId is required' }, 400);

  if (botAuth.method === 'bot-key' && agentId !== botAuth.botUserId) return c.json({ error: 'Forbidden' }, 403);
  if (body?.expiresAt !== undefined && (!Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now())) {
    return c.json({error:'Invalid ask expiry'}, 400);
  }

  if (body?.askId && gatewayAdapter.hasPermissionAsk(body.askId)) return c.json({ error: 'Ask already exists' }, 409);
  const ask = await gatewayAdapter.createNativeAsk({
    askId: body?.askId,
    larkAppId: agentId,
    botName: body?.botName,
    sessionId: body?.sessionId,
    title: body?.title,
    prompt: body?.prompt,
    questions: body?.questions,
  }, body?.expiresAt);
  return c.json({ ok: true, ask }, 201);
});

type DmResult = Awaited<ReturnType<typeof openDirectConversation>>;
async function publishDirectConversation(result: DmResult) {
  if (!('channel' in result) || !result.channel) return;
  const dto = { ...channelMetadata(result.channel), unreadCount: 0 };
  if (result.event) {
    if (result.event === 'channel.updated') {
      await broadcastChannel({ type: 'channel.created', payload: dto }, result.channel);
    }
    await broadcastChannel({ type: result.event, payload: dto }, result.channel);
    await broadcastChannelMembers(result.channel.id, result.channel);
  }
  return dto;
}

app.post('/api/dms', async (c) => {
  const body = await c.req.json<{ userId?: string; targetId?: string; targetRole?: 'human' | 'agent' }>();
  const actor = getRequestUserId(c, body.userId);
  const organizationId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(actor, organizationId))) return c.json({error:'Select a community'}, 403);
  if (!body.targetId || (body.targetRole && !['human', 'agent'].includes(body.targetRole))) return c.json({ error: 'Invalid recipient' }, 400);
  const result = await openDirectConversation(db, organizationId, actor, await listParticipants(organizationId),
    [(body.targetRole === 'human' ? 'u:' : 'a:') + body.targetId]);
  if ('error' in result && result.error) return c.json({ error: result.error }, result.status!);
  return c.json({ channel: await publishDirectConversation(result) }, result.event === 'channel.created' ? 201 : 200);
});

app.post('/api/channels/:channelId/dm-members', async (c) => {
  const id = c.req.param('channelId');
  const body = await c.req.json<{ participantKeys?: string[]; history?: DmChoice }>();
  const actor = getRequestUserId(c);
  const organizationId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(actor, organizationId))) return c.json({error:'Select a community'}, 403);
  if (!Array.isArray(body.participantKeys) || body.participantKeys.some(key => typeof key !== 'string') ||
      (body.history !== undefined && !['ask', 'include', 'start-new'].includes(body.history))) {
    return c.json({ error: 'Invalid participants or history selection' }, 400);
  }
  const result = await openDirectConversation(db, organizationId, actor, await listParticipants(organizationId),
    body.participantKeys, id, body.history);
  if ('error' in result && result.error) return c.json({ error: result.error }, result.status!);
  if (result.historyChoiceRequired) return c.json({ historyChoiceRequired: true });
  return c.json({ channel: await publishDirectConversation(result) });
});

async function listChannelMembers(channelId: string, preloadedChannel?: ChannelRow | null) {
  const [channel, rows] = await Promise.all([
    preloadedChannel
      ? Promise.resolve(preloadedChannel)
      : db.select().from(channels).where(eq(channels.id, channelId)).then((r) => r[0]),
    db.select().from(channelMembers).where(eq(channelMembers.channelId, channelId))
      .orderBy(asc(channelMembers.createdAt)),
  ]);
  if (!channel) return null;

  // Seeded channels predate explicit roster entries for their creators.
  const ownerId = channel.createdByUserId;
  if (ownerId && !rows.some((row) => row.userId === ownerId)) {
    rows.unshift({
      id: `owner:${channelId}`,
      channelId,
      userId: ownerId,
      agentId: null,
      autoReply: false,
      createdAt: channel.createdAt,
    });
  }
  return { members: rows, ownerId };
}

async function broadcastChannelMembers(channelId: string, preloadedChannel?: ChannelRow | null) {
  const roster = await listChannelMembers(channelId, preloadedChannel);
  if (!roster) return;
  await broadcastChannel(
    {
      type: 'channel.members.updated',
      payload: { channelId, members: roster.members, ownerId: roster.ownerId },
    },
    preloadedChannel ?? channelId,
  );
}

async function resolveRouteChannel(
  c: {
    get: <K extends keyof AppEnv['Variables']>(key: K) => AppEnv['Variables'][K];
  },
  channelId: string,
): Promise<ChannelRow | null> {
  const preloaded = c.get('resolvedChannel');
  if (preloaded !== undefined) return preloaded;
  const [ch] = await db.select().from(channels).where(eq(channels.id, channelId));
  return ch ?? null;
}

app.use('/api/channels/:channelId/members', async (c, next) => {
  if (c.req.method === 'POST' || c.req.method === 'DELETE') {
    const channel = await resolveRouteChannel(c, c.req.param('channelId'));
    if (channel?.soloAgentId) return c.json({ error: 'Solo chats have a fixed assistant and owner' }, 403);
    if (channel?.kind === 'dm') return c.json({ error: 'Direct message participants are fixed' }, 403);
  }
  return next();
});

app.get('/api/channels/:channelId/members', async (c) => {
  const channelId = c.req.param('channelId');
  const channel = await resolveRouteChannel(c, channelId);
  if (!channel) return c.json({ error: 'Channel not found' }, 404);
  const roster = await listChannelMembers(channelId, channel);
  if (!roster) return c.json({ error: 'Channel not found' }, 404);
  return c.json(roster);
});

app.post('/api/channels/:channelId/members', async (c) => {
  const channelId = c.req.param('channelId');
  const body = await c.req.json<{ userId?: string; agentId?: string; autoReply?: boolean }>();
  if (!body.userId && !body.agentId) {
    return c.json({ error: 'userId or agentId required' }, 400);
  }

  const channel = await resolveRouteChannel(c, channelId);
  if (!channel) return c.json({ error: 'Channel not found' }, 404);
  const actor = getRequestUserId(c, body.userId);
  if (!(await hasWorkspaceAccess(actor, c.get('authOrgId')))) return c.json({ error: 'Forbidden' }, 403);
  if (channel.archived && !body.agentId && body.userId === actor) {
    return c.json({ error: 'Archived channels are read-only' }, 409);
  }
  if (channel.visibility === 'private' && channel.organizationId &&
      !(await isOrgMember((body.agentId || body.userId)!, channel.organizationId))) {
    return c.json({ error: 'Member must belong to this community' }, 400);
  }

  if (body.agentId) {
    const [row] = await db
      .insert(channelMembers)
      .values({ channelId, agentId: body.agentId, autoReply: Boolean(body.autoReply) })
      .onConflictDoUpdate({
        target: [channelMembers.channelId, channelMembers.agentId],
        set: { autoReply: Boolean(body.autoReply) },
      })
      .returning();
    void broadcastChannelMembers(channelId, channel).catch((err) => {
      console.error('[Server] Broadcast channel members failed:', err);
    });
    return c.json({ member: row });
  }

  const userId = body.userId!;
  const row = await db.transaction(async tx => {
    const [member] = await tx.insert(channelMembers).values({ channelId, userId })
      .onConflictDoUpdate({ target: [channelMembers.channelId, channelMembers.userId], set: { userId } }).returning();
    await tx.insert(channelReads).values({ channelId, userId, hidden: false })
      .onConflictDoUpdate({ target: [channelReads.channelId, channelReads.userId], set: { hidden: false } });
    return member;
  });
  if (channel.visibility === 'private') {
    void channelRecipients(channel)
      .then((recipients) => {
        sendChannelEvent(
          { type: 'channel.created', payload: { ...channelInfo(channel), unreadCount: 0 } },
          recipients.filter(ws => ws.data.userId === userId),
        );
      })
      .catch((err) => {
        console.error('[Server] Broadcast private channel join failed:', err);
      });
  }
  void broadcastChannelMembers(channelId, channel).catch((err) => {
    console.error('[Server] Broadcast channel members failed:', err);
  });
  return c.json({ member: row });
});

app.delete('/api/channels/:channelId/members', async (c) => {
  const channelId = c.req.param('channelId');
  const channel = await resolveRouteChannel(c, channelId);
  const body = await c.req.json<{ userId?: string; agentId?: string }>();
  if (body.agentId) {
    await db
      .delete(channelMembers)
      .where(
        and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, body.agentId))
      );
  } else if (body.userId) {
    const userId = body.userId;
    if (!channel) return c.json({ error: 'Channel not found' }, 404);
    if (channel.visibility === 'private' && userId === channel.createdByUserId) {
      return c.json({ error: 'The private channel owner must remain a member' }, 400);
    }
    const recipients = channel.visibility === 'private'
      ? (await channelRecipients(channel)).filter(ws => ws.data.userId === userId) : [];
    await db.transaction(async tx => {
      await tx.delete(channelMembers).where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)));
      await tx.insert(channelReads).values({ channelId, userId, hidden: true })
        .onConflictDoUpdate({ target: [channelReads.channelId, channelReads.userId], set: { hidden: true } });
    });
    sendChannelEvent({ type: 'channel.deleted', payload: { id: channelId } }, recipients);
  }
  void broadcastChannelMembers(channelId, channel).catch((err) => {
    console.error('[Server] Broadcast channel members failed:', err);
  });
  return c.json({ ok: true });
});

app.get('/api/messages/:messageId', async (c) => {
  const messageId = c.req.param('messageId');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const organizationId = c.get('authOrgId');
  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
  if (!row) return c.json({ error: 'Message not found' }, 404);
  if (!(await channelForHistory(row.channelId, userId, organizationId))) {
    return c.json({ error: 'Message not found' }, 404);
  }
  const reactions = (await getReactionsForMessages([row.id])).get(row.id) || [];
  return c.json({ message: formatMessageRow(row, 0, reactions) });
});

app.get('/api/sessions/:sessionId/write-link', async (c) => {
  const sessionId = c.req.param('sessionId');
  const authOrgId = c.get('authOrgId');
  if (!(await canReadTerminalSession(sessionId, authOrgId, getRequestUserId(c)))) {
    return c.json({ error: 'Session not found' }, 404);
  }
  const upstreamUrl = await botmuxAdapter.getSessionWriteLink(sessionId);
  if (!upstreamUrl) {
    return c.json({ sessionId, url: null });
  }
  const shouldProxy = process.env.BOTMUX_PROXY_TERMINAL !== 'false';
  if (!shouldProxy) {
    return c.json({ sessionId, url: upstreamUrl });
  }
  const reqOrigin =
    process.env.PUBLIC_URL?.replace(/\/+$/, '') || new URL(c.req.url).origin;
  const proxiedUrl = buildProxiedTerminalUrl(reqOrigin, sessionId, upstreamUrl);
  return c.json({ sessionId, url: proxiedUrl, directUrl: upstreamUrl });
});

app.all('/api/terminal-proxy/:sessionId/*', async (c) => {
  if (!(await canReadTerminalSession(c.req.param('sessionId'), c.get('authOrgId'), getRequestUserId(c)))) {
    return c.json({ error: 'Session not found' }, 404);
  }
  const url = new URL(c.req.url);
  const upstreamUrl = resolveTerminalUpstreamUrl(url.pathname, url.search);
  if (!upstreamUrl) {
    return c.json({ error: 'Invalid terminal proxy path' }, 400);
  }
  try {
    return await proxyTerminalHttpRequest(c.req.raw, upstreamUrl);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Terminal proxy failed' },
      502,
    );
  }
});

app.post('/api/sessions/:sessionId/:op', async (c) => {
  const sessionId = c.req.param('sessionId');
  const op = c.req.param('op');
  const authOrgId = c.get('authOrgId');
  if (!(await canReadTerminalSession(sessionId, authOrgId, getRequestUserId(c)))) {
    return c.json({ error: 'Session not found' }, 404);
  }
  if (op !== 'restart' && op !== 'close' && op !== 'resume') {
    return c.json({ error: 'Unsupported session op' }, 400);
  }
  const result = await botmuxAdapter.sessionAction(sessionId, op);
  const sessions = await dispatcher.getSessions();
  await broadcastSessionsUpdated(sessions);
  return c.json(result.body as Record<string, unknown>, result.status as 200);
});

app.get('/api/sessions/:sessionId/history', async (c) => {
  const sessionId = c.req.param('sessionId');
  const authOrgId = c.get('authOrgId');
  if (!(await canReadTerminalSession(sessionId, authOrgId, getRequestUserId(c)))) {
    return c.json({ error: 'Session not found' }, 404);
  }
  const [result, localRows] = await Promise.all([
    botmuxAdapter.getSessionHistory(sessionId),
    authOrgId
      ? db
          .select({ message: messages })
          .from(messages)
          .innerJoin(channels, eq(messages.channelId, channels.id))
          .where(
            and(
              eq(messages.botmuxSessionId, sessionId),
              eq(channels.organizationId, authOrgId),
              isNull(messages.deletedAt),
            ),
          )
          .orderBy(asc(messages.createdAt))
          .limit(100)
          .then((rows) => rows.map((r) => r.message))
      : db
          .select()
          .from(messages)
          .where(and(eq(messages.botmuxSessionId, sessionId), isNull(messages.deletedAt)))
          .orderBy(asc(messages.createdAt))
          .limit(100),
  ]);

  const localMessages = localRows.map((m) => ({
    id: m.id,
    channelId: m.channelId,
    threadId: m.threadId || undefined,
    senderId: m.senderAgentId || m.senderUserId || 'u-owner',
    senderRole: m.senderAgentId ? 'agent' : 'human',
    content: m.content,
    card: m.card || undefined,
    createdAt: m.createdAt.getTime(),
  }));

  const body = result.body;
  const botmuxRecords =
    body && typeof body === 'object'
      ? ((body as Record<string, unknown>).messages ??
          (body as Record<string, unknown>).history ??
          (body as Record<string, unknown>).items)
      : undefined;
  const hasBotmuxRecords = Array.isArray(botmuxRecords) && botmuxRecords.length > 0;

  if (result.ok && hasBotmuxRecords) {
    return c.json(
      {
        ...(body as Record<string, unknown>),
        localMessages,
      },
      200
    );
  }

  if (localMessages.length > 0) {
    return c.json(
      {
        ok: true,
        source: 'buzz-local',
        sessionId,
        messages: localMessages,
        botmuxHistory: body,
      },
      200
    );
  }

  return c.json(result.body as Record<string, unknown>, result.status as 200);
});

app.get('/api/asks/pending', async (c) => {
  const asks = await listAsksForOrg(c.get('authOrgId'), getRequestUserId(c));
  return c.json({ asks });
});

app.post('/api/asks/answer', async (c) => {
  const authOrgId = c.get('authOrgId');
  const body = await c.req.json<DashboardAskAnswerRequest>();
  const allowed = await listAsksForOrg(authOrgId, getRequestUserId(c));
  const ask = allowed.find(ask => ask.askId === body.askId && ask.larkAppId === body.larkAppId);
  if (!ask) return c.json({ error: 'Ask not found' }, 404);
  const owner = ask.permissionOwnerId;
  if (owner && owner !== c.get('authUserId')) return c.json({ error: 'Forbidden' }, 403);
  if (owner && (!Array.isArray(body.selections) || body.selections.length !== 1 ||
      !Array.isArray(body.selections[0]) || body.selections[0].length !== 1 ||
      !['allow_once', 'reject'].includes(body.selections[0][0]))) return c.json({ error: 'Invalid permission answer' }, 400);
  const result = await dispatcher.answerAsk({
    askId: ask.askId, larkAppId: ask.larkAppId, selections: body.selections, by: owner || body.by,
  }, owner);
  const asks = await dispatcher.getPendingAsks();
  await broadcastAsksUpdated(asks);
  return c.json(result.body as Record<string, unknown>, result.status as 200);
});

app.get('/api/agents', async (c) => {
  const authOrgId = c.get('authOrgId');
  const visible = await dispatcher.listAgents(authOrgId);
  const agents = visible.map((a) => ({
    id: a.id,
    name: a.name,
    role: 'agent' as const,
    avatarUrl: a.avatarUrl || undefined,
    description: a.description || undefined,
    archived: a.archived,
    workingDir: a.workingDir || undefined,
    status: a.online ? ('online' as const) : ('offline' as const),
    cliId: a.cliId || undefined,
    adapterType: a.adapterType,
    capabilities: a.capabilities,
  }));
  return c.json({ agents });
});

app.post('/api/agents/provision', async (c) => {
  const userId = getRequestUserId(c);
  const body = await c.req.json<{
    agentId?: string;
    adapterType?: 'botmux' | 'gateway' | 'webhook';
    externalId?: string;
    name?: string;
    description?: string;
    systemPrompt?: string;
    avatarUrl?: string;
    cliId?: string;
    workingDir?: string;
    capabilities?: string[];
    webhookUrl?: string;
    webhookSecret?: string;
    channelId?: string;
    channelName?: string;
    organizationId?: string;
    community?: string;
    autoReply?: boolean;
    issueKey?: boolean;
    keyScope?: 'bot' | 'bot-server';
  }>().catch(() => null);

  const name = body?.name?.trim();
  if (!name) return c.json({ error: 'name is required' }, 400);

  const authUserId = c.get('authUserId');
  const sessionOrgId = c.get('authOrgId');

  // P0-1: Only system admins may issue multi-bot `bot-server_` keys
  let isAdmin = false;
  if (authUserId) {
    const [caller] = await db
      .select({ role: authSchema.user.role })
      .from(authSchema.user)
      .where(eq(authSchema.user.id, authUserId))
      .limit(1);
    isAdmin = caller?.role === 'admin';
  }
  if (body?.issueKey && body?.keyScope === 'bot-server' && !isAdmin) {
    return c.json({ error: 'Forbidden: only admins can issue bot-server keys' }, 403);
  }

  // Validate webhookUrl against SSRF / blocked hosts
  let validatedWebhookUrl: string | undefined;
  if (body?.webhookUrl !== undefined && body.webhookUrl.trim()) {
    const check = validateWebhookUrl(body.webhookUrl);
    if (!check.ok) {
      return c.json({ error: check.error }, 400);
    }
    validatedWebhookUrl = check.url;
  }

  const rawChannelId = body?.channelId?.trim();
  const rawChannelName = body?.channelName?.trim().replace(/^#/, '');
  const requestedCommunity = body?.organizationId?.trim() || body?.community?.trim();

  // Resolve effective organization (Community) so device-auth / bearer CLI sessions
  // without an activeOrganizationId never silently provision "invisible" agents.
  let authOrgId = sessionOrgId;
  if (authUserId && (requestedCommunity || !authOrgId)) {
    const userOrgs = await db
      .select({
        id: authSchema.organization.id,
        name: authSchema.organization.name,
        slug: authSchema.organization.slug,
      })
      .from(authSchema.member)
      .innerJoin(
        authSchema.organization,
        eq(authSchema.member.organizationId, authSchema.organization.id),
      )
      .where(eq(authSchema.member.userId, authUserId));

    if (requestedCommunity) {
      const lower = requestedCommunity.toLowerCase();
      const matched =
        userOrgs.find(
          (o) => o.id === requestedCommunity || o.slug === requestedCommunity || o.name === requestedCommunity,
        ) ??
        userOrgs.find(
          (o) => o.slug.toLowerCase() === lower || o.name.toLowerCase() === lower,
        );
      if (!matched) {
        return c.json(
          { error: `Community "${requestedCommunity}" not found or you are not a member` },
          404,
        );
      }
      authOrgId = matched.id;
    } else if (userOrgs.length === 1) {
      authOrgId = userOrgs[0]!.id;
    } else if (userOrgs.length > 1) {
      // If a channel UUID was provided and belongs to one of the user's communities, infer it
      let inferredFromChannel: string | null = null;
      if (rawChannelId) {
        const [ch] = await db.select().from(channels).where(eq(channels.id, rawChannelId));
        if (ch?.organizationId && userOrgs.some((o) => o.id === ch.organizationId)) {
          inferredFromChannel = ch.organizationId;
        }
      }
      if (inferredFromChannel) {
        authOrgId = inferredFromChannel;
      } else {
        const names = userOrgs.map((o) => `${o.name} (${o.slug})`).join(', ');
        return c.json(
          {
            error: `No active community selected. You belong to multiple communities: ${names}. Run "bub community use <name|slug|id>" or pass --community <name|slug|id>.`,
          },
          400,
        );
      }
    }
  }

  if (authOrgId && (!authUserId || !(await isOrgMember(authUserId, authOrgId)))) {
    return c.json({ error: 'Community membership required' }, 403);
  }

  // Validate requested channel BEFORE mutating DB so missing channel returns 404
  let targetChannel: typeof channels.$inferSelect | undefined;
  if (rawChannelId || rawChannelName) {
    const [ch] = rawChannelId
      ? await db.select().from(channels).where(eq(channels.id, rawChannelId))
      : await db.select().from(channels).where(
          authOrgId
            ? and(eq(channels.name, rawChannelName!), eq(channels.organizationId, authOrgId))
            : eq(channels.name, rawChannelName!),
        );
    if (!ch || !channelBelongsToOrg(ch, authOrgId) || !(await canReadChannel(ch, getRequestUserId(c)))) {
      return c.json({ error: 'Channel not found' }, 404);
    }
    if (ch.soloAgentId) return c.json({ error: 'Solo chats have a fixed assistant and owner' }, 403);
    targetChannel = ch;
  }

  const adapterType = body?.adapterType ?? (validatedWebhookUrl ? 'webhook' : 'gateway');
  const externalId = body?.externalId?.trim() || body?.agentId?.trim() || undefined;

  // Idempotent lookup scoped to current organization by agentId or (adapterType, externalId)
  const requestedAgentId = body?.agentId?.trim();
  const findExistingAgent = async () => {
    if (!requestedAgentId && !externalId) return undefined;
    const matchConditions = [
      ...(requestedAgentId ? [sql`${agentProfiles.agentId} = ${requestedAgentId}`] : []),
      ...(externalId
        ? [
            sql`(COALESCE(${agentProfiles.organizationId}, '') = ${authOrgId ?? ''} AND ${agentProfiles.adapterType} = ${adapterType} AND ${agentProfiles.externalId} = ${externalId})`,
          ]
        : []),
    ];
    const rows = await db
      .select()
      .from(agentProfiles)
      .where(sql.join(matchConditions, sql` OR `))
      .limit(2);
    return (
      rows.find((row) => requestedAgentId && row.agentId === requestedAgentId) ??
      rows[0]
    );
  };

  let existing = await findExistingAgent();
  const mayManage = (row: typeof agentProfiles.$inferSelect) =>
    !row.ownerUserId || row.ownerUserId === authUserId || isAdmin;
  if (existing && !mayManage(existing)) return c.json({ error: 'Only the agent owner can manage this agent' }, 403);

  let agentId =
    existing?.agentId ||
    body?.agentId?.trim() ||
    `agent_${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'bot'}_${randomUUID().slice(0, 6)}`;

  try {
    await dispatcher.upsertAgents([
      {
        agentId,
        organizationId: authOrgId ?? existing?.organizationId ?? null,
        ownerUserId: existing?.ownerUserId ?? authUserId ?? null,
        adapterType,
        externalId: externalId ?? agentId,
        defaultName: name,
        description: body?.description,
        systemPrompt: body?.systemPrompt,
        avatarUrl: body?.avatarUrl,
        cliId: body?.cliId,
        workingDir: body?.workingDir,
        capabilities: body?.capabilities,
        webhookUrl: validatedWebhookUrl,
        webhookSecret: body?.webhookSecret,
      },
    ], isAdmin ? undefined : sql`(${agentProfiles.ownerUserId} IS NULL OR ${agentProfiles.ownerUserId} = ${authUserId})`);
  } catch (err) {
    // Handle concurrent provision unique-index race gracefully
    const raced = await findExistingAgent();
    if (!raced) throw err;
    if (!mayManage(raced)) return c.json({ error: 'Only the agent owner can manage this agent' }, 403);
    const code = (err as { code?: string; cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
    if (code !== '23505') throw err;
    existing = raced;
    agentId = raced.agentId;
  }

  let apiKey: string | undefined;
  if (authUserId) {
    const botEmail = `${agentId.replace(/[^a-zA-Z0-9._-]+/g, '_').toLowerCase()}@bot.bubai.local`;
    try {
      await auth.api.createBotUser({
        body: { id: agentId, name, email: botEmail, createdByUserId: authUserId },
      });
    } catch {
      // Already exists — idempotent
    }

    if (authOrgId) {
      const existingOrgMember = await db
        .select({ id: authSchema.member.id })
        .from(authSchema.member)
        .where(
          and(
            eq(authSchema.member.organizationId, authOrgId),
            eq(authSchema.member.userId, agentId),
          ),
        )
        .limit(1);
      if (existingOrgMember.length === 0) {
        try {
          await db.insert(authSchema.member).values({
            id: randomUUID(),
            organizationId: authOrgId,
            userId: agentId,
            role: 'member',
            createdAt: new Date(),
          });
        } catch {
          // Ignore duplicate membership race
        }
      }
    }

    if (body?.issueKey) {
      const scope = body.keyScope === 'bot-server' ? 'bot-server' : 'bot';
      const issued = await botCredentials(auth.api, scope).issueBotKey(agentId, {
        name: `cli-${adapterType}`,
      });
      apiKey = issued.key;
    }
  }

  let joinedChannelId: string | undefined;
  if (targetChannel) {
    joinedChannelId = targetChannel.id;
    const existingMember = await db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, targetChannel.id), eq(channelMembers.agentId, agentId)));
    if (existingMember.length > 0) {
      if (body?.autoReply !== undefined) {
        await db
          .update(channelMembers)
          .set({ autoReply: Boolean(body.autoReply) })
          .where(eq(channelMembers.id, existingMember[0].id));
      }
    } else {
      await db.insert(channelMembers).values({
        channelId: targetChannel.id,
        agentId,
        autoReply: Boolean(body?.autoReply),
      });
    }
    await broadcastChannelMembers(targetChannel.id, targetChannel);
  }

  const resolvedAgent = await dispatcher.getAgent(agentId);
  void broadcastPresenceUpdated(authOrgId).catch((err) => {
    console.error('[Server] Broadcast presence after provision failed:', err);
  });
  return c.json(
    {
      ok: true,
      created: !existing,
      agent: resolvedAgent
        ? {
            id: resolvedAgent.id,
            name: resolvedAgent.name,
            role: 'agent' as const,
            avatarUrl: resolvedAgent.avatarUrl || undefined,
            description: resolvedAgent.description || undefined,
            archived: resolvedAgent.archived,
            workingDir: resolvedAgent.workingDir || undefined,
            status: resolvedAgent.online ? ('online' as const) : ('offline' as const),
            cliId: resolvedAgent.cliId || undefined,
            adapterType: resolvedAgent.adapterType,
            capabilities: resolvedAgent.capabilities,
          }
        : {
            id: agentId,
            name,
            role: 'agent' as const,
            status: 'offline' as const,
            adapterType,
            capabilities: body?.capabilities ?? [],
          },
      ...(authOrgId ? { organizationId: authOrgId } : {}),
      ...(joinedChannelId ? { channelId: joinedChannelId } : {}),
      ...(apiKey ? { apiKey } : {}),
      provisionedBy: userId,
    },
    existing ? 200 : 201,
  );
});

app.get('/api/agents/:agentId/activity', async c => {
  const userId = getRequestUserId(c, c.req.query('userId'));
  const orgId = c.get('authOrgId');
  const channelId = c.req.query('channelId');
  if (channelId && !MESSAGE_ID_PATTERN.test(channelId)) return c.json({ error: 'Invalid channel ID' }, 400);
  if (!(await hasWorkspaceAccess(userId, orgId))) return c.json({ error: 'Forbidden' }, 403);
  const rows = await db.select({ message: messages }).from(messages)
    .innerJoin(channels, eq(messages.channelId, channels.id))
    .where(and(eq(messages.senderAgentId, c.req.param('agentId')), isNull(messages.deletedAt),
      channelAccessCondition(userId), orgId ? eq(channels.organizationId, orgId) : undefined,
      channelId ? eq(channels.id, channelId) : undefined))
    .orderBy(desc(messages.createdAt), desc(messages.id)).limit(100);
  c.header('Cache-Control', 'private, no-store');
  return c.json({ messages: rows.reverse().map(({ message }) => formatMessageRow(message)) });
});

app.get('/api/agents/:agentId', async (c) => {
  const agentId = c.req.param('agentId');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const authOrgId = c.get('authOrgId');
  if (!(await hasWorkspaceAccess(userId, authOrgId))) return c.json({ error: 'Forbidden' }, 403);
  const detail = await buildAgentDetail(agentId, userId, authOrgId);
  if (!detail) return c.json({ error: 'Agent not found' }, 404);
  return c.json({ agent: detail });
});

app.patch('/api/agents/:agentId', async (c) => {
  const agentId = c.req.param('agentId');
  const userId = getRequestUserId(c, c.req.query('userId'));
  const authOrgId = c.get('authOrgId');
  if (authOrgId && !(await isOrgMember(agentId, authOrgId))) {
    return c.json({ error: 'Agent not found' }, 404);
  }
  const body = await c.req.json<{
    displayName?: string | null;
    description?: string | null;
    systemPrompt?: string | null;
    avatarUrl?: string | null;
    archived?: boolean;
  }>();

  const existing = await db
    .select()
    .from(agentProfiles)
    .where(eq(agentProfiles.agentId, agentId));
  const current = existing[0];
  const actor = c.get('authUserId');
  const ownerAccess = sql`(${agentProfiles.ownerUserId} IS NULL OR ${agentProfiles.ownerUserId} = ${actor} OR
    EXISTS (SELECT 1 FROM ${authSchema.user} WHERE ${authSchema.user.id} = ${actor} AND ${authSchema.user.role} = 'admin'))`;

  const nextDisplayName =
    body.displayName !== undefined ? body.displayName?.trim() || null : (current?.displayName ?? null);
  const nextDescription =
    body.description !== undefined
      ? body.description?.trim().slice(0, 280) || null
      : (current?.description ?? null);
  const nextSystemPrompt =
    body.systemPrompt !== undefined ? body.systemPrompt ?? null : (current?.systemPrompt ?? null);
  const nextAvatarUrl =
    body.avatarUrl !== undefined ? body.avatarUrl?.trim() || null : (current?.avatarUrl ?? null);
  const nextArchived = body.archived !== undefined ? Boolean(body.archived) : (current?.archived ?? false);

  const updatedAgents = await db
    .insert(agentProfiles)
    .values({
      agentId,
      displayName: nextDisplayName,
      description: nextDescription,
      systemPrompt: nextSystemPrompt,
      avatarUrl: nextAvatarUrl,
      archived: nextArchived,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: agentProfiles.agentId,
      setWhere: ownerAccess,
      set: {
        displayName: nextDisplayName,
        description: nextDescription,
        systemPrompt: nextSystemPrompt,
        avatarUrl: nextAvatarUrl,
        archived: nextArchived,
        updatedAt: new Date(),
      },
    }).returning({ id: agentProfiles.agentId });
  if (!updatedAgents.length) return c.json({ error: 'Only the agent owner can manage this agent' }, 403);

  // Keep Better Auth bot user display name / avatar aligned if a bot user row exists
  if (body.displayName !== undefined || body.avatarUrl !== undefined) {
    await db
      .update(authSchema.user)
      .set({
        ...(nextDisplayName ? { name: nextDisplayName } : {}),
        ...(body.avatarUrl !== undefined ? { image: nextAvatarUrl } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(authSchema.user.id, agentId), eq(authSchema.user.kind, 'BOT')));
  }

  await broadcastPresenceUpdated(authOrgId);
  const detail = await buildAgentDetail(agentId, userId, authOrgId);
  return c.json({ agent: detail });
});

await syncBotmuxAndSeedDefaults();

botmuxAdapter.subscribeEvents((eventName) => {
  if (eventName === 'sessions' || eventName === 'session' || eventName === 'message') {
    void dispatcher.getSessions().then((sessions) => broadcastSessionsUpdated(sessions));
    void dispatcher.getPendingAsks().then((asks) => broadcastAsksUpdated(asks));
    void runBotmuxTurnPoll();
  }
  // Upstream events have no confirmed channel audience. Send only the viewer-filtered updates above.
});

async function notifyExpiredChannels() {
  const expired = await archiveExpiredChannels(db);
  for (const channel of expired) {
    await broadcastChannel({ type: 'channel.updated', payload: channelInfo(channel) }, channel);
  }
}

await notifyExpiredChannels();
setInterval(() => {
  void notifyExpiredChannels().catch(error => console.error('[Server] Could not archive temporary channels', error));
}, 30_000).unref();

const server = Bun.serve<WsClientData>({
  port: PORT,
  hostname: BIND_HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/ws/bot') {
      const botAuth = await verifyBotRequest(
        auth,
        req.headers,
        BUZZ_BOT_TOKEN,
        url.searchParams.get('token'),
        AUTH_REQUIRED,
      );
      if (!botAuth.ok) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (
        server.upgrade(req, {
          data: {
            kind: 'bot-gateway',
            connectionId: `gw_${randomUUID()}`,
            botUserId: botAuth.botUserId,
            isServerKey: botAuth.method !== 'bot-key',
            boundAgentIds: new Set<string>(),
          },
        })
      ) {
        return undefined;
      }
      return new Response('Bot Gateway WebSocket upgrade failed', { status: 400 });
    }
    if (url.pathname === '/ws') {
      const wsHeaders = buildSessionHeaders(req.headers, url.searchParams.get('token'));
      const identity = await resolveRequestIdentity({
        auth,
        headers: wsHeaders,
        authRequired: AUTH_REQUIRED,
      });
      if (!identity) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (
        server.upgrade(req, {
          data: {
            kind: 'chat',
            userId: identity.authenticated ? identity.userId : undefined,
            organizationId: identity.organizationId ?? undefined,
            authenticated: identity.authenticated,
          },
        })
      ) {
        return undefined;
      }
      return new Response('WebSocket upgrade failed', { status: 400 });
    }
    if (
      url.pathname.startsWith('/api/terminal-proxy/') &&
      req.headers.get('upgrade')?.toLowerCase() === 'websocket'
    ) {
      const wsHeaders = buildSessionHeaders(req.headers, url.searchParams.get('token'));
      const identity = await resolveRequestIdentity({
        auth,
        headers: wsHeaders,
        authRequired: AUTH_REQUIRED,
      });
      if (!identity) {
        return new Response('Unauthorized', { status: 401 });
      }
      const proxySid = url.pathname.split('/')[3];
      if (
        !proxySid ||
        !(await canReadTerminalSession(decodeURIComponent(proxySid), identity.organizationId, identity.userId))
      ) {
        return new Response('Forbidden', { status: 403 });
      }
      const upstreamHttp = resolveTerminalUpstreamUrl(url.pathname, url.search);
      if (upstreamHttp) {
        const upstreamWsUrl = upstreamHttp.replace(/^http/i, 'ws');
        if (
          server.upgrade(req, {
            data: { kind: 'terminal-proxy', upstreamWsUrl, upstreamWs: null, pendingFrames: [] },
          })
        ) {
          return undefined;
        }
      }
      return new Response('Terminal WebSocket upgrade failed', { status: 400 });
    }
    if (
      STATIC_DIR &&
      !url.pathname.startsWith('/api/') &&
      url.pathname !== '/healthz' &&
      url.pathname !== '/ws'
    ) {
      const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
      const candidate = path.resolve(STATIC_DIR, `.${reqPath}`);
      if (candidate.startsWith(STATIC_DIR) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const file = Bun.file(candidate);
        return new Response(file, {
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            ...(reqPath.startsWith('/assets/')
              ? { 'Cache-Control': 'public, max-age=31536000, immutable' }
              : {}),
          },
        });
      }
      const indexFile = path.join(STATIC_DIR, 'index.html');
      if (fs.existsSync(indexFile)) {
        return new Response(Bun.file(indexFile), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
    }
    return app.fetch(req);
  },
  websocket: {
    idleTimeout: 960,
    sendPings: true,
    open(ws) {
      if (ws.data.kind === 'bot-gateway') {
        gatewayAdapter.handleOpen(ws as unknown as ServerWebSocket<BotGatewayWsData>);
        return;
      }
      if (ws.data.kind === 'terminal-proxy' && ws.data.upstreamWsUrl) {
        const upstream = new WebSocket(ws.data.upstreamWsUrl);
        upstream.binaryType = 'arraybuffer';
        ws.data.upstreamWs = upstream;
        upstream.addEventListener('open', () => {
          const queued = ws.data.pendingFrames ?? [];
          ws.data.pendingFrames = [];
          for (const frame of queued) {
            upstream.send(frame);
          }
        });
        upstream.addEventListener('message', (evt) => {
          try {
            if (typeof evt.data === 'string' || evt.data instanceof ArrayBuffer) {
              ws.send(evt.data);
            }
          } catch {
            // client closed
          }
        });
        upstream.addEventListener('close', () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        });
        upstream.addEventListener('error', () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        });
        return;
      }
      clients.add(ws);
    },
    async message(ws, raw) {
      if (ws.data.kind === 'bot-gateway') {
        await gatewayAdapter.handleMessage(ws as unknown as ServerWebSocket<BotGatewayWsData>, raw);
        return;
      }
      if (ws.data.kind === 'terminal-proxy') {
        const upstream = ws.data.upstreamWs;
        const payload = typeof raw === 'string' ? raw : new Uint8Array(raw);
        if (upstream && upstream.readyState === WebSocket.OPEN) {
          upstream.send(payload);
        } else {
          ws.data.pendingFrames = ws.data.pendingFrames ?? [];
          ws.data.pendingFrames.push(payload);
        }
        return;
      }
      let failSend: ((message: string) => void) | undefined;
      try {
        const event = JSON.parse(String(raw)) as
          | { type: 'ping' }
          | { type: 'presence.identify'; payload: { userId: string } }
          | { type: 'typing.start'; payload: { channelId: string; userId: string } }
          | {
              type: 'message.send';
              payload: {
                messageId?: string;
                channelId: string;
                senderId: string;
                content: string;
                threadId?: string;
                replyToId?: string;
                shareToChannel?: boolean;
                attachments?: MessageAttachment[];
                mentions?: StructuredMention[];
              };
            };

        if (event.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', payload: { ts: Date.now() } }));
          }
          return;
        }

        if (event.type === 'presence.identify') {
          if (!ws.data.authenticated) {
            ws.data.userId = event.payload.userId;
          }
          await broadcastPresenceUpdated(ws.data.organizationId ?? null);
          return;
        }

        if (event.type === 'typing.start') {
          const { channelId, userId: payloadUserId } = event.payload || {};
          const userId = ws.data.authenticated ? ws.data.userId : payloadUserId;
          if (channelId && userId) {
            const [channel] = await db.select().from(channels).where(eq(channels.id, channelId));
            if (channel && channelBelongsToOrg(channel, ws.data.organizationId) && await canReadChannel(channel, userId)) {
              await broadcastChannel(
                {
                  type: 'typing.updated',
                  payload: { channelId, userId, typing: true },
                },
                channel,
              );
            }
          }
          return;
        }

        if (event.type === 'message.send') {
          const {
            messageId,
            channelId,
            senderId: payloadSenderId,
            content,
            threadId,
            replyToId,
            attachments,
            mentions: rawMentions,
          } = event.payload;
          const structuredMentions: StructuredMention[] | undefined = Array.isArray(rawMentions)
            ? rawMentions
                .filter(
                  (item): item is StructuredMention =>
                    Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id.trim().length > 0),
                )
                .slice(0, 50)
                .map((item) => ({
                  id: item.id.trim(),
                  ...(item.role === 'agent' || item.role === 'human' ? { role: item.role } : {}),
                  ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
                }))
            : undefined;
          const senderId = (ws.data.authenticated && ws.data.userId) || payloadSenderId;
          if (messageId !== undefined) {
            failSend = (message) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                  type: 'message.send_failed',
                  payload: { messageId, message },
                }));
              }
            };
          }
          if (
            messageId !== undefined &&
            (typeof messageId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(messageId))
          ) {
            failSend?.('The message ID is invalid.');
            return;
          }
          const trimmed = content.trim();
          const hasFiles = Array.isArray(attachments) && attachments.length > 0;
          if (!trimmed && !hasFiles) {
            failSend?.('Enter a message or add an attachment.');
            return;
          }

          const storedThreadId = threadId?.toLowerCase() || null;
          const storedReplyToId = storedThreadId ? replyToId?.toLowerCase() || null : null;
          const storedAttachments = hasFiles ? attachments : null;
          const [channelRow] = await db
            .select()
            .from(channels)
            .where(eq(channels.id, channelId));
          if (!channelRow) {
            failSend?.('This channel no longer exists.');
            return;
          }
          if (!channelBelongsToOrg(channelRow, ws.data.organizationId) || !(await canReadChannel(channelRow, senderId))) {
            failSend?.('Forbidden: this channel is unavailable.');
            return;
          }

          const share = event.payload.shareToChannel === true && Boolean(storedThreadId);
          const closed = channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now());
          const { saved, reference } = closed ? {} : await db.transaction(async tx => {
            const [saved] = await tx.insert(messages).values({
              id: messageId, channelId, threadId: storedThreadId, replyToId: storedReplyToId,
              senderUserId: senderId, content: trimmed, attachments: storedAttachments,
              ...(structuredMentions && structuredMentions.length > 0 ? { adapterMeta: { mentions: structuredMentions } } : {}),
            }).onConflictDoNothing({ target: messages.id }).returning();
            if (!saved || !share) return { saved };
            // A channel reference links to the one canonical reply; only that reply dispatches a turn.
            const [reference] = await tx.insert(messages).values({
              channelId, senderUserId: senderId, replyToId: saved.id,
              content: `[View thread reply](#channel=${channelId}&message=${saved.id})`,
            }).returning();
            return { saved, reference };
          });

          if (!saved) {
            if (messageId === undefined) return;
            const [existing] = await db.select().from(messages).where(eq(messages.id, messageId));
            if (!existing) {
              failSend?.(
                closed ? 'This channel is archived.' : 'Could not send the message. Try again.'
              );
              return;
            }
            if (
              existing.channelId !== channelRow.id ||
              existing.senderUserId !== senderId ||
              existing.threadId !== storedThreadId ||
              existing.replyToId !== storedReplyToId ||
              (!existing.updatedAt && (
                existing.content !== trimmed || !isDeepStrictEqual(existing.attachments, storedAttachments)
              ))
            ) {
              failSend?.('This message ID is already in use.');
              return;
            }
            if (existing.deletedAt) {
              failSend?.('This message was already sent and has since been deleted.');
              return;
            }
            failSend = undefined;
            ws.send(JSON.stringify({ type: 'message.created', payload: formatMessageRow(existing) }));
            return;
          }

          failSend = undefined;
          await broadcastChannel(
            { type: 'message.created', payload: formatMessageRow(saved) },
            channelRow,
          );

          if (reference) await broadcastChannel({ type: 'message.created', payload: formatMessageRow(reference) }, channelRow);

          queueMobileNotifications(channelRow, saved);

          // Auto-unhide DM for all participants when a new message arrives
          if (channelRow.kind === 'dm') {
            await db
              .update(channelReads)
              .set({ hidden: false })
              .where(eq(channelReads.channelId, channelId));
            await broadcastChannel(
              {
                type: 'channel.updated',
                payload: {
                  id: channelRow.id,
                  name: channelRow.name,
                  topic: channelRow.topic,
                  kind: 'dm' as const,
                  replyMode: parseReplyMode(channelRow.replyMode, DEFAULT_REPLY_MODE),
                  archived: false,
                  createdByUserId: channelRow.createdByUserId || undefined,
                  dmKey: channelRow.dmKey || undefined,
                  unreadCount: 1,
                  createdAt: channelRow.createdAt.getTime(),
                },
              },
              channelRow,
            );
          }

          await dispatchAgentTurnsForMessage({ channelRow, saved, mentions: structuredMentions });
        }
      } catch (err) {
        console.error('[Server] WS message error:', err);
        failSend?.('Could not send the message. Try again.');
      }
    },
    async close(ws) {
      if (ws.data.kind === 'bot-gateway') {
        await gatewayAdapter.handleClose(ws as unknown as ServerWebSocket<BotGatewayWsData>);
        return;
      }
      if (ws.data.kind === 'terminal-proxy') {
        try {
          ws.data.upstreamWs?.close();
        } catch {
          // ignore
        }
        ws.data.upstreamWs = null;
        return;
      }
      clients.delete(ws);
      await broadcastPresenceUpdated(ws.data.organizationId ?? null);
    },
  },
});

scheduleBotmuxResultPoll();

console.log(`[Server] Bun + Hono server listening on http://${BIND_HOST || '0.0.0.0'}:${PORT} (db=${dbDriver}, storage=${uploadStorage.driver}: ${uploadStorage.detail})`);
if (STATIC_DIR) console.log(`[Server] Serving static frontend from ${STATIC_DIR}`);
console.log(
  `[Server] Bot Gateway WS enabled at /ws/bot; Botmux direct adapter ${botmuxAdapter.isEnabled() ? `connected to ${BOTMUX_ENDPOINT} (${botmuxAdapter.getCachedBots().length} bots)` : 'disabled'}`,
);

let shuttingDown = false;
function handleGracefulShutdown(signalName: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] Received ${signalName}, draining connections with WS 1012 (Service Restart)...`);
  for (const ws of clients) {
    try {
      ws.close(1012, 'Service Restart');
    } catch {
      // ignore
    }
  }
  gatewayAdapter.closeAll(1012, 'Service Restart');
  const forceExit = setTimeout(() => process.exit(0), 10_000);
  forceExit.unref();
  void Promise.resolve(server.stop(false)).finally(() => {
    clearTimeout(forceExit);
    process.exit(0);
  });
}

process.once('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.once('SIGINT', () => handleGracefulShutdown('SIGINT'));
