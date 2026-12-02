/**
 * Group chat PostgreSQL schema copied/adapted from references/agentes-chat/packages/db/src/schema/chat.ts
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export type AgentProgressStepKind =
  | 'read'
  | 'shell'
  | 'task'
  | 'search'
  | 'edit'
  | 'web'
  | 'tool';

export type AgentProgressStepStatus = 'running' | 'done' | 'failed';

export interface AgentProgressStep {
  id: string;
  kind: AgentProgressStepKind;
  label: string;
  status: AgentProgressStepStatus;
  detail?: string;
}

export interface AgentProgressSnapshot {
  activeLabel?: string;
  toolCount: number;
  steps: AgentProgressStep[];
  updatedAt?: number;
}

export type MessageCardStatus =
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'timeout'
  | 'dispatch_failed';

export interface MessageCardData {
  title: string;
  status: MessageCardStatus;
  phase?: 'connecting' | 'thinking';
  parallel?: boolean;
  triggerMessageId?: string;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  progress?: AgentProgressSnapshot;
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
}

export const soloWorkspaces = pgTable('solo_workspaces', {
  id: uuid('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  ownerUserId: text('owner_user_id').notNull(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [index().on(t.organizationId, t.ownerUserId)]);

export const channels = pgTable(
  'channels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    topic: text('topic').notNull().default(''),
    ttlSeconds: integer('ttl_seconds'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    visibility: text('visibility').notNull().default('public'),
    kind: text('kind').notNull().default('channel'),
    replyMode: text('reply_mode').notNull().default('follow_source'),
    archived: boolean('archived').notNull().default(false),
    dmKey: text('dm_key'),
    soloAgentId: text('solo_agent_id'),
    soloWorkspaceId: uuid('solo_workspace_id').references(() => soloWorkspaces.id, { onDelete: 'set null' }),
    soloTitle: text('solo_title'),
    soloSeedDigest: text('solo_seed_digest'),
    organizationId: text('organization_id'),
    createdByUserId: text('created_by_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
);

// The bridge may deliver an accepted turn after its gateway connection has gone away.
export interface AsyncAgentTurnContext {
  threadId: string | null;
  triggerMessageId?: string;
  agentRequestId: string | null;
  attachmentSourceId?: string | null;
  botId: string;
  botName: string;
  startedAt: number;
  phase: 'connecting' | 'thinking' | 'working';
  progress?: AgentProgressSnapshot;
  initialAdapterMeta: Record<string, unknown> | null;
  nextHop: number;
  parallel?: boolean;
}

export const asyncAgentTurns = pgTable('async_agent_turns', {
  id: uuid('id').primaryKey(),
  channelId: uuid('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  context: jsonb('context').$type<AsyncAgentTurnContext>().notNull(),
  settledSilently: boolean('settled_silently').notNull().default(false),
});

export const profileStatuses = pgTable('profile_statuses', {
  userId: text('user_id').primaryKey(),
  text: text('text').notNull(),
  emoji: text('emoji').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const pushDevices = pgTable('push_devices', {
  token: text('token').primaryKey(),
  userId: text('user_id').notNull(),
  platform: text('platform').notNull(),
});

export const channelCanvases = pgTable('channel_canvases', {
  channelId: uuid('channel_id').primaryKey().references(() => channels.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  revision: integer('revision').notNull(),
});

export const channelReads = pgTable(
  'channel_reads',
  {
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().default(sql`'epoch'::timestamptz`),
    muted: boolean('muted').notNull().default(false),
    hidden: boolean('hidden').notNull().default(false),
    markedUnread: boolean('marked_unread').notNull().default(false),
    pinned: boolean('pinned').notNull().default(false),
    starred: boolean('starred').notNull().default(false),
    groupId: text('group_id'),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.userId] }),
    index('channel_reads_user_idx').on(t.userId, t.channelId),
  ]
);

export const sidebarGroups = pgTable(
  'sidebar_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.userId)]
);

export const threadReads = pgTable(
  'thread_reads',
  {
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    rootMessageId: uuid('root_message_id').notNull(),
    userId: text('user_id').notNull(),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.rootMessageId, t.userId] }),
    index('thread_reads_user_channel_idx').on(t.userId, t.channelId, t.rootMessageId),
  ]
);

export type TriggerMode = 'mention' | 'always' | 'smart';

export interface AcceptUserPolicy {
  mode: 'all' | 'owner_only' | 'allowlist';
  allowedUserIds?: string[];
  blockedUserIds?: string[];
}

export const channelMembers = pgTable(
  'channel_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    userId: text('user_id'),
    agentId: text('agent_id'),
    autoReply: boolean('auto_reply').notNull().default(false),
    triggerMode: text('trigger_mode').$type<TriggerMode | null>(),
    smartGuide: text('smart_guide'),
    acceptUsers: jsonb('accept_users').$type<AcceptUserPolicy | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index().on(t.channelId),
    index().on(t.userId),
    index().on(t.agentId),
    unique().on(t.channelId, t.userId),
    unique().on(t.channelId, t.agentId),
  ]
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    threadId: uuid('thread_id'),
    replyToId: uuid('reply_to_id'),
    agentRequestId: uuid('agent_request_id'),
    senderUserId: text('sender_user_id'),
    senderAgentId: text('sender_agent_id'),
    content: text('content').notNull(),
    card: jsonb('card').$type<MessageCardData | null>(),
    attachments: jsonb('attachments').$type<MessageAttachment[] | null>(),
    botmuxSessionId: text('botmux_session_id'),
    adapterMeta: jsonb('adapter_meta').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    index().on(t.channelId, t.createdAt),
    index().on(t.threadId, t.createdAt),
    index('messages_channel_roots_created_idx')
      .on(t.channelId, t.createdAt, t.id)
      .where(sql`${t.threadId} IS NULL AND ${t.deletedAt} IS NULL`),
    index('messages_channel_thread_created_idx')
      .on(t.channelId, t.threadId, t.createdAt, t.id)
      .where(sql`${t.threadId} IS NOT NULL AND ${t.deletedAt} IS NULL`),
    index('messages_sender_agent_created_idx')
      .on(t.senderAgentId, t.createdAt, t.id)
      .where(sql`${t.senderAgentId} IS NOT NULL AND ${t.deletedAt} IS NULL`),
    index('messages_running_agent_created_idx').on(t.createdAt)
      .where(sql`${t.senderAgentId} IS NOT NULL AND ${t.deletedAt} IS NULL AND ${t.card}->>'status' = 'running'`),
  ]
);

export const messageReminders = pgTable('message_reminders', {
  messageId: uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
}, t => [primaryKey({ columns: [t.userId, t.messageId] }), index().on(t.userId, t.dueAt)]);

// Rows actually seen since the last channel-wide "mark read". Separate from
// channelReads so reading the newest page never acknowledges an older gap.
export const visibleRootReads = pgTable(
  'visible_root_reads',
  {
    messageId: uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    activityAt: timestamp('activity_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.userId] }),
    index('visible_root_reads_user_msg_idx').on(t.userId, t.messageId),
  ],
);

export const messageReactions = pgTable(
  'message_reactions',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    emoji: text('emoji').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.userId, t.emoji] })]
);

export const messagePins = pgTable(
  'message_pins',
  {
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    pinnedByUserId: text('pinned_by_user_id').notNull(),
    pinnedAt: timestamp('pinned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.messageId] })]
);

export const botmuxBindings = pgTable(
  'botmux_bindings',
  {
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    botId: text('bot_id').notNull(),
    sessionId: text('session_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.botId] })]
);

export const agentProfiles = pgTable('agent_profiles', {
  agentId: text('agent_id').primaryKey(),
  organizationId: text('organization_id'),
  ownerUserId: text('owner_user_id'),
  adapterType: text('adapter_type').notNull().default('botmux'),
  externalId: text('external_id'),
  defaultName: text('default_name'),
  displayName: text('display_name'),
  description: text('description'),
  systemPrompt: text('system_prompt'),
  avatarUrl: text('avatar_url'),
  cliId: text('cli_id'),
  workingDir: text('working_dir'),
  capabilities: jsonb('capabilities').$type<string[] | null>(),
  webhookUrl: text('webhook_url'),
  webhookSecret: text('webhook_secret'),
  defaultTriggerMode: text('default_trigger_mode').$type<TriggerMode>().notNull().default('mention'),
  defaultSmartGuide: text('default_smart_guide'),
  defaultAcceptUsers: jsonb('default_accept_users').$type<AcceptUserPolicy | null>(),
  archived: boolean('archived').notNull().default(false),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const uploads = pgTable(
  'uploads',
  {
    storedName: text('stored_name').primaryKey(),
    privateChannelId: uuid('private_channel_id'),
    pendingAttachment: jsonb('pending_attachment').$type<MessageAttachment>(),
    organizationId: text('organization_id'),
    uploadedByUserId: text('uploaded_by_user_id'),
    mimeType: text('mime_type').notNull().default('application/octet-stream'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.organizationId)]
);
