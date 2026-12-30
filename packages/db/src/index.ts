import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPg } from '@prisma/adapter-pg';
import type {
  SqlDriverAdapter,
  SqlDriverAdapterFactory,
  SqlQuery,
  SqlQueryable,
  Transaction,
} from '@prisma/driver-adapter-utils';
import { Pool, type PoolConfig } from 'pg';
import { Prisma, PrismaClient } from './generated/prisma/client.js';
import { PrismaPGlite } from './pglite-adapter.js';

export * from './types.js';
export { Prisma, PrismaClient, PrismaPGlite };
export type ChatPrismaClient = PrismaClient;

function parsePositiveIntEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function buildPgPoolConfig(databaseUrl: string): PoolConfig {
  const parsed = new URL(databaseUrl);
  const sslmode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  const sslnegotiation = (parsed.searchParams.get('sslnegotiation') || '').toLowerCase();
  const basePoolConfig: PoolConfig = {
    max: parsePositiveIntEnv('DB_POOL_MAX', 25),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: parsePositiveIntEnv('DB_POOL_CONNECTION_TIMEOUT_MS', 5_000),
    statement_timeout: parsePositiveIntEnv('DB_STATEMENT_TIMEOUT_MS', 30_000),
    lock_timeout: parsePositiveIntEnv('DB_LOCK_TIMEOUT_MS', 5_000),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  };

  // Direct TLS (PostgreSQL 17+): immediately negotiate TLS with ALPN "postgresql"
  // instead of sending a plaintext SSLRequest packet.
  if (sslnegotiation === 'direct') {
    const host = parsed.hostname;
    const port = Number(parsed.port || 5432);
    const rejectUnauthorized = sslmode === 'verify-full' || sslmode === 'verify-ca';
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('sslnegotiation');
    return {
      ...basePoolConfig,
      connectionString: parsed.toString(),
      ssl: false,
      stream: () => {
        const sock = tls.connect({
          host,
          port,
          ...(net.isIP(host) ? {} : { servername: host }),
          ALPNProtocols: ['postgresql'],
          rejectUnauthorized,
        });
        // pg calls stream.connect(port, host) after constructing the stream,
        // whereas tls.connect() has already initiated the TLS connection.
        (sock as unknown as { connect: () => typeof sock }).connect = () => sock;
        return sock;
      },
    };
  }

  if (sslmode === 'require' || sslmode === 'prefer') {
    parsed.searchParams.delete('sslmode');
    return {
      ...basePoolConfig,
      connectionString: parsed.toString(),
      ssl: { rejectUnauthorized: false },
    };
  }

  if (sslmode === 'verify-full' || sslmode === 'verify-ca') {
    parsed.searchParams.delete('sslmode');
    return {
      ...basePoolConfig,
      connectionString: parsed.toString(),
      ssl: { rejectUnauthorized: true },
    };
  }

  return { ...basePoolConfig, connectionString: databaseUrl };
}

const DDL = `
CREATE TABLE IF NOT EXISTS "user" (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  email_verified boolean NOT NULL DEFAULT false,
  image text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  role text,
  banned boolean DEFAULT false,
  ban_reason text,
  ban_expires timestamp,
  kind text NOT NULL DEFAULT 'HUMAN',
  bot_created_by_user_id text,
  locale text
);
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS locale text;

CREATE TABLE IF NOT EXISTS channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  topic text NOT NULL DEFAULT '',
  visibility text NOT NULL DEFAULT 'public',
  kind text NOT NULL DEFAULT 'channel',
  reply_mode text NOT NULL DEFAULT 'follow_source',
  max_agent_mention_hops integer,
  archived boolean NOT NULL DEFAULT false,
  auto_title_status text NOT NULL DEFAULT 'manual',
  dm_key text,
  organization_id text,
  created_by_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE channels ADD COLUMN IF NOT EXISTS dm_key text;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS reply_mode text NOT NULL DEFAULT 'follow_source';
ALTER TABLE channels ADD COLUMN IF NOT EXISTS max_agent_mention_hops integer;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS ttl_seconds integer;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
ALTER TABLE channels ADD COLUMN IF NOT EXISTS auto_title_status text NOT NULL DEFAULT 'manual';
ALTER TABLE channels ADD COLUMN IF NOT EXISTS organization_id text;
CREATE INDEX IF NOT EXISTS channels_expiry_idx ON channels (expires_at) WHERE archived = false AND expires_at IS NOT NULL;
ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_name_key;
ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_dm_key_key;
CREATE INDEX IF NOT EXISTS channels_organization_idx ON channels (organization_id);
CREATE UNIQUE INDEX IF NOT EXISTS channels_org_name_uidx ON channels (COALESCE(organization_id, ''), name);
CREATE UNIQUE INDEX IF NOT EXISTS channels_org_dm_key_uidx ON channels (COALESCE(organization_id, ''), dm_key) WHERE dm_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS async_agent_turns (
  id uuid PRIMARY KEY,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  context jsonb NOT NULL,
  settled_silently boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS async_agent_turns_active_idx
  ON async_agent_turns (id) WHERE settled_silently = false;
CREATE INDEX IF NOT EXISTS async_agent_turns_settled_idx
  ON async_agent_turns (id) WHERE settled_silently = true;
CREATE INDEX IF NOT EXISTS async_agent_turns_channel_idx
  ON async_agent_turns (channel_id);

CREATE TABLE IF NOT EXISTS profile_statuses (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  text text NOT NULL,
  emoji text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS push_devices (
  token text PRIMARY KEY,
  user_id text NOT NULL,
  platform text NOT NULL,
  locale text
);
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS locale text;
CREATE TABLE IF NOT EXISTS channel_reads (
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  last_read_at timestamptz NOT NULL DEFAULT 'epoch'::timestamptz,
  muted boolean NOT NULL DEFAULT false,
  hidden boolean NOT NULL DEFAULT false,
  marked_unread boolean NOT NULL DEFAULT false,
  starred boolean NOT NULL DEFAULT false,
  group_id text,
  PRIMARY KEY (channel_id, user_id)
);

-- Creating channel preferences (mute, star, membership) does not acknowledge any messages.
ALTER TABLE channel_reads ALTER COLUMN last_read_at SET DEFAULT 'epoch'::timestamptz;
ALTER TABLE channel_reads ADD COLUMN IF NOT EXISTS hidden boolean NOT NULL DEFAULT false;
ALTER TABLE channel_reads ADD COLUMN IF NOT EXISTS marked_unread boolean NOT NULL DEFAULT false;
ALTER TABLE channel_reads ADD COLUMN IF NOT EXISTS starred boolean NOT NULL DEFAULT false;
ALTER TABLE channel_reads ADD COLUMN IF NOT EXISTS group_id text;

CREATE TABLE IF NOT EXISTS sidebar_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  organization_id text,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE sidebar_groups ADD COLUMN IF NOT EXISTS organization_id text;
CREATE INDEX IF NOT EXISTS sidebar_groups_user_idx ON sidebar_groups (user_id);
CREATE INDEX IF NOT EXISTS sidebar_groups_user_org_idx ON sidebar_groups (user_id, organization_id);

UPDATE sidebar_groups sg
SET organization_id = sub.organization_id
FROM (
  SELECT DISTINCT ON (cr.group_id) cr.group_id, c.organization_id
  FROM channel_reads cr
  JOIN channels c ON c.id = cr.channel_id
  WHERE cr.group_id IS NOT NULL AND c.organization_id IS NOT NULL
  GROUP BY cr.group_id, c.organization_id
  ORDER BY cr.group_id, COUNT(*) DESC
) sub
WHERE sg.organization_id IS NULL AND sg.id::text = sub.group_id;

DO $$
BEGIN
  IF to_regclass('public.member') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS member_org_user_idx ON "member" (organization_id, user_id);
    UPDATE sidebar_groups sg
    SET organization_id = (
      SELECT m.organization_id
      FROM member m
      WHERE m.user_id = sg.user_id
      ORDER BY m.created_at ASC
      LIMIT 1
    )
    WHERE sg.organization_id IS NULL
      AND EXISTS (SELECT 1 FROM member m WHERE m.user_id = sg.user_id);
  END IF;
END $$;

ALTER TABLE channel_reads ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS channel_canvases (
  channel_id uuid PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
  content text NOT NULL,
  revision integer NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_reads (
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  root_message_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  last_read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (root_message_id, user_id)
);

CREATE TABLE IF NOT EXISTS channel_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id text REFERENCES "user"(id) ON DELETE CASCADE,
  agent_id text,
  auto_reply boolean NOT NULL DEFAULT false,
  trigger_mode text,
  smart_guide text,
  accept_users jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id, user_id),
  UNIQUE (channel_id, agent_id)
);
ALTER TABLE channel_members ADD COLUMN IF NOT EXISTS trigger_mode text;
ALTER TABLE channel_members ADD COLUMN IF NOT EXISTS smart_guide text;
ALTER TABLE channel_members ADD COLUMN IF NOT EXISTS accept_users jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS channel_members_channel_user_uidx ON channel_members (channel_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS channel_members_channel_agent_uidx ON channel_members (channel_id, agent_id);
CREATE INDEX IF NOT EXISTS channel_members_user_channel_idx ON channel_members (user_id, channel_id);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  thread_id uuid,
  reply_to_id uuid,
  sender_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  sender_agent_id text,
  content text NOT NULL,
  card jsonb,
  attachments jsonb,
  botmux_session_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  deleted_at timestamptz,
  activity_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS agent_request_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS adapter_meta jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS activity_at timestamptz;

CREATE OR REPLACE FUNCTION sync_message_activity_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.card->>'status' = 'completed' AND NEW.updated_at IS NOT NULL THEN
    NEW.activity_at := NEW.updated_at;
  ELSE
    NEW.activity_at := COALESCE(NEW.created_at, now());
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER sync_message_activity_at_trg
  BEFORE INSERT OR UPDATE OF card, updated_at, created_at, activity_at ON messages
  FOR EACH ROW EXECUTE FUNCTION sync_message_activity_at();
UPDATE messages
SET activity_at = CASE
  WHEN card->>'status' = 'completed' AND updated_at IS NOT NULL THEN updated_at
  ELSE COALESCE(created_at, now())
END
WHERE activity_at IS NULL;

-- AFTER INSERT runs only for a newly persisted message, including retried sends.
CREATE OR REPLACE FUNCTION refresh_temporary_channel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND ttl_seconds IS NOT NULL) THEN
    UPDATE channels SET expires_at = GREATEST(expires_at, now() + ttl_seconds * interval '1 second')
      WHERE id = NEW.channel_id AND archived = false AND expires_at > now();
    IF NOT FOUND THEN RAISE EXCEPTION 'Temporary channel has expired'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER refresh_temporary_channel_on_message AFTER INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION refresh_temporary_channel();

CREATE INDEX IF NOT EXISTS messages_channel_created_idx ON messages (channel_id, created_at);
CREATE INDEX IF NOT EXISTS messages_thread_created_idx ON messages (thread_id, created_at);
CREATE INDEX IF NOT EXISTS messages_channel_roots_created_idx
  ON messages (channel_id, created_at DESC, id DESC)
  WHERE thread_id IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_channel_thread_created_idx
  ON messages (channel_id, thread_id, created_at DESC, id DESC)
  WHERE thread_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_sender_agent_created_idx
  ON messages (sender_agent_id, created_at DESC, id DESC)
  WHERE sender_agent_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_running_agent_created_idx ON messages (created_at)
  WHERE sender_agent_id IS NOT NULL AND deleted_at IS NULL AND card->>'status' = 'running';
CREATE INDEX IF NOT EXISTS messages_botmux_session_idx
  ON messages (botmux_session_id)
  WHERE botmux_session_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_channel_roots_activity_idx
  ON messages (channel_id, activity_at DESC, id DESC)
  WHERE thread_id IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_channel_threads_activity_idx
  ON messages (channel_id, activity_at DESC)
  WHERE thread_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_channel_active_created_idx
  ON messages (channel_id, created_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS channel_reads_user_idx ON channel_reads (user_id, channel_id);
CREATE INDEX IF NOT EXISTS thread_reads_user_channel_idx ON thread_reads (user_id, channel_id, root_message_id);

CREATE TABLE IF NOT EXISTS message_reminders (
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  due_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS message_reminders_user_due_idx ON message_reminders (user_id, due_at);

CREATE TABLE IF NOT EXISTS visible_root_reads (
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  activity_at timestamptz NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS visible_root_reads_user_msg_idx ON visible_root_reads (user_id, message_id);

CREATE TABLE IF NOT EXISTS message_reactions (
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  emoji text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS message_pins (
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by_user_id text NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, message_id)
);

CREATE TABLE IF NOT EXISTS botmux_bindings (
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  session_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, bot_id)
);
CREATE INDEX IF NOT EXISTS botmux_bindings_session_idx ON botmux_bindings (session_id);

CREATE TABLE IF NOT EXISTS agent_profiles (
  agent_id text PRIMARY KEY,
  adapter_type text NOT NULL DEFAULT 'botmux',
  external_id text,
  default_name text,
  display_name text,
  description text,
  system_prompt text,
  avatar_url text,
  cli_id text,
  working_dir text,
  capabilities jsonb,
  runtime_config jsonb,
  webhook_url text,
  webhook_secret text,
  archived boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS organization_id text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS owner_user_id text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS adapter_type text NOT NULL DEFAULT 'botmux';
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS external_id text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS default_name text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS cli_id text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS working_dir text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS capabilities jsonb;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS runtime_config jsonb;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS webhook_url text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS webhook_secret text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS default_trigger_mode text NOT NULL DEFAULT 'mention';
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS default_smart_guide text;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS default_accept_users jsonb;
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS agent_profiles_org_adapter_ext_uidx
  ON agent_profiles (COALESCE(organization_id, ''), adapter_type, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_profiles_org_archived_idx ON agent_profiles (organization_id, archived);

CREATE TABLE IF NOT EXISTS activity_read_marks (
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  scope uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  grouped boolean NOT NULL,
  through timestamptz NOT NULL,
  unread boolean NOT NULL,
  PRIMARY KEY (user_id, scope, grouped)
);

CREATE TABLE IF NOT EXISTS uploads (
  stored_name text PRIMARY KEY,
  organization_id text,
  uploaded_by_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  mime_type text NOT NULL DEFAULT 'application/octet-stream',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Keep the file bound even if its message or its channel is later removed.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS private_channel_id uuid;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS pending_attachment jsonb;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS object_key text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS original_name text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS size integer;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS channel_id uuid;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS scope text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS sha256 text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS width integer;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS height integer;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS duration_ms integer;
CREATE INDEX IF NOT EXISTS uploads_pending_solo_idx ON uploads (private_channel_id) WHERE pending_attachment IS NOT NULL;
CREATE INDEX IF NOT EXISTS uploads_unbound_prefix_idx ON uploads (left(stored_name, 36)) WHERE private_channel_id IS NULL;
CREATE OR REPLACE FUNCTION bind_private_attachments() RETURNS trigger AS $bind$
BEGIN
  IF jsonb_typeof(NEW.attachments) = 'array' AND EXISTS (
    SELECT 1 FROM channels WHERE id = NEW.channel_id AND (kind = 'dm' OR visibility = 'private')
  ) THEN
    UPDATE uploads u SET private_channel_id = NEW.channel_id
    FROM jsonb_array_elements(NEW.attachments) a
    WHERE u.private_channel_id IS NULL AND left(u.stored_name, 36) = a->>'id'
      AND (u.uploaded_by_user_id = NEW.sender_user_id OR
        (u.uploaded_by_user_id IS NULL AND NEW.sender_agent_id IS NOT NULL));
  END IF;
  RETURN NEW;
END;
$bind$ LANGUAGE plpgsql;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'bind_private_message_attachments' AND tgrelid = 'messages'::regclass) THEN
    CREATE TRIGGER bind_private_message_attachments AFTER INSERT OR UPDATE OF attachments ON messages
      FOR EACH ROW WHEN (NEW.attachments IS NOT NULL) EXECUTE FUNCTION bind_private_attachments();
    UPDATE uploads u SET private_channel_id = m.channel_id FROM messages m JOIN channels c ON c.id = m.channel_id,
      LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.attachments) = 'array' THEN m.attachments ELSE '[]'::jsonb END) a
      WHERE u.private_channel_id IS NULL AND left(u.stored_name, 36) = a->>'id'
        AND (c.kind = 'dm' OR c.visibility = 'private')
        AND (u.uploaded_by_user_id = m.sender_user_id OR (u.uploaded_by_user_id IS NULL AND m.sender_agent_id IS NOT NULL));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS uploads_org_idx ON uploads (organization_id);
CREATE INDEX IF NOT EXISTS uploads_channel_idx ON uploads (channel_id);
CREATE INDEX IF NOT EXISTS uploads_sha256_idx ON uploads (sha256);

CREATE TABLE IF NOT EXISTS agent_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  channel_id uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  thread_id uuid,
  bot_id text NOT NULL,
  created_by_user_id text,
  title text,
  prompt text NOT NULL,
  schedule_kind text NOT NULL DEFAULT 'interval',
  interval_sec integer NOT NULL DEFAULT 0,
  cron_expr text,
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  run_at timestamptz,
  expires_at timestamptz,
  silent boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_run_status text,
  last_turn_id uuid,
  consecutive_failures integer NOT NULL DEFAULT 0,
  run_count integer NOT NULL DEFAULT 0,
  max_runs integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS title text;
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS schedule_kind text NOT NULL DEFAULT 'interval';
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS cron_expr text;
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'Asia/Shanghai';
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS run_at timestamptz;
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS agent_schedules_due_idx ON agent_schedules (enabled, next_run_at);
CREATE INDEX IF NOT EXISTS agent_schedules_channel_idx ON agent_schedules (channel_id, enabled);
CREATE INDEX IF NOT EXISTS agent_schedules_bot_idx ON agent_schedules (bot_id, enabled);
CREATE INDEX IF NOT EXISTS agent_schedules_org_enabled_idx ON agent_schedules (organization_id, enabled);

CREATE TABLE IF NOT EXISTS agent_schedule_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL REFERENCES agent_schedules(id) ON DELETE CASCADE,
  turn_id uuid,
  message_id uuid,
  status text NOT NULL DEFAULT 'running',
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS agent_schedule_runs_schedule_idx ON agent_schedule_runs (schedule_id, started_at);
CREATE INDEX IF NOT EXISTS agent_schedule_runs_running_turn_idx ON agent_schedule_runs (turn_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS agent_schedule_runs_turn_idx ON agent_schedule_runs (turn_id);
CREATE INDEX IF NOT EXISTS agent_schedule_runs_running_schedule_idx ON agent_schedule_runs (schedule_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS agent_schedule_runs_terminal_started_idx ON agent_schedule_runs (started_at) WHERE status NOT IN ('running', 'pending');

CREATE TABLE IF NOT EXISTS workshop_plugins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  plugin_id text NOT NULL,
  version text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  tagline text NOT NULL DEFAULT '',
  source_type text NOT NULL DEFAULT 'custom',
  source_url text,
  manifest_json text NOT NULL,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS workshop_plugins_org_plugin_uidx ON workshop_plugins (organization_id, plugin_id);
CREATE INDEX IF NOT EXISTS workshop_plugins_org_idx ON workshop_plugins (organization_id);

CREATE TABLE IF NOT EXISTS workshop_installations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  plugin_id text NOT NULL,
  version text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  config_json text NOT NULL DEFAULT '{}',
  bot_id text,
  endpoint_url text,
  transport_mode text,
  status text NOT NULL DEFAULT 'active',
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_error text,
  last_tested_at timestamptz,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workshop_installations_org_idx ON workshop_installations (organization_id);
CREATE INDEX IF NOT EXISTS workshop_installations_bot_idx ON workshop_installations (bot_id);

CREATE TABLE IF NOT EXISTS workshop_secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  installation_id uuid NOT NULL REFERENCES workshop_installations(id) ON DELETE CASCADE,
  secret_key text NOT NULL,
  ciphertext text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  masked_value text NOT NULL,
  rotated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS workshop_secrets_install_key_uidx ON workshop_secrets (installation_id, secret_key);
CREATE INDEX IF NOT EXISTS workshop_secrets_org_idx ON workshop_secrets (organization_id);

CREATE TABLE IF NOT EXISTS workshop_delivery_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  installation_id uuid NOT NULL REFERENCES workshop_installations(id) ON DELETE CASCADE,
  direction text NOT NULL,
  event_type text NOT NULL,
  delivery_id text NOT NULL,
  turn_id text,
  http_status integer,
  latency_ms integer,
  attempt integer NOT NULL DEFAULT 1,
  ok boolean NOT NULL DEFAULT false,
  error text,
  request_preview text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workshop_delivery_logs_install_idx ON workshop_delivery_logs (installation_id, created_at);
CREATE INDEX IF NOT EXISTS workshop_delivery_logs_dedup_idx ON workshop_delivery_logs (installation_id, delivery_id);
CREATE INDEX IF NOT EXISTS workshop_delivery_logs_created_at_idx ON workshop_delivery_logs (created_at);

CREATE TABLE IF NOT EXISTS workshop_inbound_dedup (
  installation_id uuid NOT NULL REFERENCES workshop_installations(id) ON DELETE CASCADE,
  delivery_id text NOT NULL,
  turn_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS workshop_inbound_dedup_created_at_idx ON workshop_inbound_dedup (created_at);

INSERT INTO workshop_inbound_dedup (installation_id, delivery_id, turn_id, created_at)
SELECT DISTINCT ON (installation_id, delivery_id)
  installation_id,
  delivery_id,
  turn_id,
  created_at
FROM workshop_delivery_logs
WHERE direction = 'inbound'
  AND delivery_id IS NOT NULL
  AND created_at >= now() - interval '7 days'
ORDER BY installation_id, delivery_id, (turn_id IS NULL) ASC, created_at ASC
ON CONFLICT (installation_id, delivery_id) DO NOTHING;

DROP INDEX IF EXISTS workshop_delivery_logs_inbound_unique_idx;

CREATE TABLE IF NOT EXISTS external_channel_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  installation_id uuid NOT NULL REFERENCES workshop_installations(id) ON DELETE CASCADE,
  platform text NOT NULL,
  external_chat_id text NOT NULL,
  external_chat_name text,
  chat_type text NOT NULL DEFAULT 'group',
  external_thread_id text,
  bub_channel_id uuid NOT NULL,
  bot_id text,
  sync_mode text NOT NULL DEFAULT 'isolated_bridge',
  enabled boolean NOT NULL DEFAULT true,
  policy_json text NOT NULL DEFAULT '{}',
  last_activity_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE external_channel_bindings ADD COLUMN IF NOT EXISTS external_chat_name text;
ALTER TABLE external_channel_bindings ADD COLUMN IF NOT EXISTS chat_type text NOT NULL DEFAULT 'group';
ALTER TABLE external_channel_bindings ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
ALTER TABLE external_channel_bindings ADD COLUMN IF NOT EXISTS policy_json text NOT NULL DEFAULT '{}';
ALTER TABLE external_channel_bindings ADD COLUMN IF NOT EXISTS last_activity_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS external_channel_bindings_uidx ON external_channel_bindings (installation_id, platform, external_chat_id);
CREATE INDEX IF NOT EXISTS external_channel_bindings_channel_idx ON external_channel_bindings (bub_channel_id);

CREATE TABLE IF NOT EXISTS workspace_plans (
  organization_id text PRIMARY KEY,
  plan text NOT NULL DEFAULT 'free',
  status text NOT NULL DEFAULT 'active',
  overrides jsonb,
  expires_at timestamptz,
  updated_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "llm_usage_bucket" (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  window_kind text NOT NULL,
  window_start timestamptz NOT NULL,
  prompt_tokens bigint NOT NULL DEFAULT 0,
  completion_tokens bigint NOT NULL DEFAULT 0,
  total_tokens bigint NOT NULL DEFAULT 0,
  reserved_tokens bigint NOT NULL DEFAULT 0,
  request_count integer NOT NULL DEFAULT 0,
  reserved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "llm_usage_bucket_scope_window_uidx"
  ON "llm_usage_bucket" (scope_id, window_kind, window_start);
CREATE INDEX IF NOT EXISTS "llm_usage_bucket_updated_at_idx"
  ON "llm_usage_bucket" (updated_at);

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  team_size text,
  plan_interest text,
  note text,
  locale text,
  source text NOT NULL DEFAULT 'home_hero',
  status text NOT NULL DEFAULT 'pending',
  ip_hash text,
  user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS waitlist_entries_status_created_idx ON waitlist_entries (status, created_at);

CREATE TABLE IF NOT EXISTS workspace_invite_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  token text NOT NULL UNIQUE,
  role text NOT NULL DEFAULT 'member',
  created_by_user_id text NOT NULL,
  max_uses integer,
  use_count integer NOT NULL DEFAULT 0,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_invite_links_org_created_idx
  ON workspace_invite_links (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bot_sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  bot_id text,
  owner_user_id text NOT NULL,
  visibility text NOT NULL DEFAULT 'workspace',
  enabled boolean NOT NULL DEFAULT true,
  acl_version integer NOT NULL DEFAULT 1,
  link_token_hash text,
  link_token_enc text,
  active_version integer NOT NULL DEFAULT 0,
  spa_fallback boolean NOT NULL DEFAULT false,
  db_policy_json text NOT NULL DEFAULT '{}',
  db_snapshot_key text,
  db_size_bytes bigint NOT NULL DEFAULT 0,
  static_size_bytes bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bot_sites_org_updated_idx
  ON bot_sites (organization_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS bot_sites_bot_idx
  ON bot_sites (bot_id);

CREATE TABLE IF NOT EXISTS bot_site_deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id uuid NOT NULL REFERENCES bot_sites(id) ON DELETE CASCADE,
  version integer NOT NULL,
  manifest_json text NOT NULL DEFAULT '{}',
  file_count integer NOT NULL DEFAULT 0,
  total_bytes bigint NOT NULL DEFAULT 0,
  created_by_user_id text,
  created_by_bot_id text,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_site_deployments_site_version_uidx
  ON bot_site_deployments (site_id, version);
CREATE INDEX IF NOT EXISTS bot_site_deployments_site_created_idx
  ON bot_site_deployments (site_id, created_at DESC);

DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    INSERT INTO "user" (id, name, email, email_verified, image, kind)
    SELECT id, name, id || '@legacy.bubai.local', false, avatar_url, 'HUMAN'
    FROM users
    ON CONFLICT (id) DO NOTHING;

    ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_created_by_user_id_fkey;
    ALTER TABLE channel_reads DROP CONSTRAINT IF EXISTS channel_reads_user_id_fkey;
    ALTER TABLE sidebar_groups DROP CONSTRAINT IF EXISTS sidebar_groups_user_id_fkey;
    ALTER TABLE thread_reads DROP CONSTRAINT IF EXISTS thread_reads_user_id_fkey;
    ALTER TABLE channel_members DROP CONSTRAINT IF EXISTS channel_members_user_id_fkey;
    ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sender_user_id_fkey;

    ALTER TABLE channels ADD CONSTRAINT channels_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES "user"(id) ON DELETE SET NULL;
    ALTER TABLE channel_reads ADD CONSTRAINT channel_reads_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    ALTER TABLE sidebar_groups ADD CONSTRAINT sidebar_groups_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    ALTER TABLE thread_reads ADD CONSTRAINT thread_reads_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    ALTER TABLE channel_members ADD CONSTRAINT channel_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
    ALTER TABLE messages ADD CONSTRAINT messages_sender_user_id_fkey FOREIGN KEY (sender_user_id) REFERENCES "user"(id) ON DELETE SET NULL;

    DROP TABLE users;
  END IF;
END $$;
`;

export interface DbRequestMetrics {
  queries: number;
}

const dbMetricsStorage = new AsyncLocalStorage<DbRequestMetrics>();

export async function runWithDbMetrics<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; queries: number }> {
  const store: DbRequestMetrics = { queries: 0 };
  const result = await dbMetricsStorage.run(store, fn);
  return { result, queries: store.queries };
}

function isWriteSql(sqlText: string): boolean {
  const head = sqlText.trimStart().slice(0, 64).toUpperCase();
  return /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/.test(head) ||
    (head.startsWith('WITH ') && /\b(INSERT|UPDATE|DELETE)\b/i.test(sqlText));
}

function attachFaultInjection(
  target: { query: (...args: any[]) => any },
  readDelayMs: number,
  writeDelayMs: number,
) {
  if (readDelayMs <= 0 && writeDelayMs <= 0) return;
  const origQuery = target.query.bind(target);
  target.query = async (...args: any[]) => {
    const first = args[0];
    const sqlText = typeof first === 'string' ? first : (typeof first?.text === 'string' ? first.text : '');
    const delay = isWriteSql(sqlText) ? writeDelayMs : readDelayMs;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    return origQuery(...args);
  };
}

function isTxControlSql(sqlText: string): boolean {
  const head = sqlText.trimStart().slice(0, 32).toUpperCase();
  return /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|SET\s+TRANSACTION)\b/.test(head);
}

export interface SlowQueryInfo {
  sqlOperation: string;
  table?: string;
  durationMs: number;
  driver: 'postgres' | 'pglite';
}

const SQL_LEADING_COMMENTS_RE = /^(?:\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))+/;
const SQL_FIRST_VERB_RE = /^([A-Za-z]+)/;
const SQL_TABLE_RE =
  /\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:ONLY\s+)?(?:(?:"?[a-zA-Z0-9_]+"?)\.)?"?([a-zA-Z0-9_]+)"?/i;

export function extractSafeSqlMetadata(sqlText: string): {
  sqlOperation: string;
  table?: string;
} {
  const stripped = sqlText.replace(SQL_LEADING_COMMENTS_RE, '').trimStart();
  const verbMatch = SQL_FIRST_VERB_RE.exec(stripped);
  const sqlOperation = verbMatch?.[1] ? verbMatch[1].toUpperCase() : 'UNKNOWN';
  const tableMatch = SQL_TABLE_RE.exec(stripped);
  const table = tableMatch?.[1] || undefined;
  return table ? { sqlOperation, table } : { sqlOperation };
}

interface InstrumentationConfig {
  recordMetrics: boolean;
  onQuery: () => void;
  slowQueryThresholdMs: number;
  onSlowQuery?: (info: SlowQueryInfo) => void;
  driver: 'postgres' | 'pglite';
}

function wrapQueryableWithMetrics<T extends SqlQueryable>(
  target: T,
  cfg: InstrumentationConfig,
): T {
  const reportIfSlow = (sqlText: string, startedAt: number) => {
    if (!cfg.onSlowQuery) return;
    const durationMs = performance.now() - startedAt;
    if (durationMs < cfg.slowQueryThresholdMs) return;
    const { sqlOperation, table } = extractSafeSqlMetadata(sqlText);
    try {
      cfg.onSlowQuery({
        sqlOperation,
        ...(table ? { table } : {}),
        durationMs: Math.round(durationMs * 100) / 100,
        driver: cfg.driver,
      });
    } catch {
      // Never allow telemetry/logging callbacks to break database execution.
    }
  };

  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'queryRaw') {
        return async (query: SqlQuery) => {
          if (cfg.recordMetrics && !isTxControlSql(query.sql)) cfg.onQuery();
          if (!cfg.onSlowQuery) return obj.queryRaw(query);
          const startedAt = performance.now();
          try {
            return await obj.queryRaw(query);
          } finally {
            reportIfSlow(query.sql, startedAt);
          }
        };
      }
      if (prop === 'executeRaw') {
        return async (query: SqlQuery) => {
          if (cfg.recordMetrics && !isTxControlSql(query.sql)) cfg.onQuery();
          if (!cfg.onSlowQuery) return obj.executeRaw(query);
          const startedAt = performance.now();
          try {
            return await obj.executeRaw(query);
          } finally {
            reportIfSlow(query.sql, startedAt);
          }
        };
      }
      if (prop === 'startTransaction') {
        const adapter = obj as unknown as SqlDriverAdapter;
        return async (...args: Parameters<SqlDriverAdapter['startTransaction']>) => {
          const tx: Transaction = await adapter.startTransaction(...args);
          return wrapQueryableWithMetrics(tx, cfg);
        };
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
}

function instrumentAdapterFactory(
  factory: SqlDriverAdapterFactory,
  cfg: InstrumentationConfig,
): SqlDriverAdapterFactory {
  return {
    provider: factory.provider,
    adapterName: factory.adapterName,
    async connect() {
      const adapter = await factory.connect();
      return wrapQueryableWithMetrics(adapter, cfg);
    },
  };
}

export interface OpenChatDatabaseOptions {
  dataDir?: string;
  databaseUrl?: string;
  /** Optional SQL DDL executed before chat tables (e.g. AUTH_DDL from @bubai/auth). */
  beforeDdl?: string;
  /** Enable per-request SQL query counting via AsyncLocalStorage (defaults to BUBAI_DB_METRICS=1). */
  enableMetrics?: boolean;
  /** Threshold in milliseconds above which `onSlowQuery` is invoked (defaults to 200). */
  slowQueryThresholdMs?: number;
  /** Safe slow-query callback receiving only SQL operation, optional table name, durationMs, and driver. */
  onSlowQuery?: (info: SlowQueryInfo) => void;
}

export async function openChatDatabase(
  options?: string | OpenChatDatabaseOptions,
): Promise<{
  driver: 'postgres' | 'pglite';
  pglite?: PGlite;
  pool?: Pool;
  prisma: ChatPrismaClient;
  close: () => Promise<void>;
}> {
  const opts: OpenChatDatabaseOptions =
    typeof options === 'string' ? { dataDir: options } : options || {};
  const databaseUrl = opts.databaseUrl ?? process.env.DATABASE_URL?.trim();
  const fullDdl = opts.beforeDdl ? `${opts.beforeDdl}\n${DDL}` : DDL;
  const metricsEnabled = opts.enableMetrics ?? process.env.BUBAI_DB_METRICS === '1';
  const slowQueryThresholdMs =
    typeof opts.slowQueryThresholdMs === 'number' &&
    Number.isFinite(opts.slowQueryThresholdMs) &&
    opts.slowQueryThresholdMs >= 0
      ? opts.slowQueryThresholdMs
      : 200;
  const shouldInstrument = metricsEnabled || Boolean(opts.onSlowQuery);
  const readDelayMs = Number(process.env.BUBAI_DB_FAULT_READ_MS || 0);
  const writeDelayMs = Number(process.env.BUBAI_DB_FAULT_WRITE_MS || 0);
  const recordQuery = () => {
    const store = dbMetricsStorage.getStore();
    if (store) store.queries += 1;
  };

  if (databaseUrl) {
    const pool = new Pool(buildPgPoolConfig(databaseUrl));
    pool.on('error', (err) => {
      console.error('[DB] Unexpected idle PostgreSQL client error:', err);
    });
    const ddlClient = await pool.connect();
    try {
      await ddlClient.query('SET statement_timeout = 120000; SET lock_timeout = 30000;');
      await ddlClient.query(fullDdl);
    } finally {
      ddlClient.release(true);
    }
    attachFaultInjection(pool, readDelayMs, writeDelayMs);
    const rawAdapter = new PrismaPg(pool);
    const adapter = shouldInstrument
      ? instrumentAdapterFactory(rawAdapter, {
          recordMetrics: metricsEnabled,
          onQuery: recordQuery,
          slowQueryThresholdMs,
          onSlowQuery: opts.onSlowQuery,
          driver: 'postgres',
        })
      : rawAdapter;
    const prisma = new PrismaClient({ adapter });
    return {
      driver: 'postgres',
      pool,
      prisma,
      close: async () => {
        await prisma.$disconnect();
        await pool.end();
      },
    };
  }

  const dir = opts.dataDir || path.resolve(process.cwd(), '.data/pglite');
  fs.mkdirSync(dir, { recursive: true });
  const pglite = new PGlite(dir);
  await pglite.waitReady;
  await pglite.exec(fullDdl);
  attachFaultInjection(pglite, readDelayMs, writeDelayMs);
  const rawAdapter = new PrismaPGlite(pglite);
  const adapter = shouldInstrument
    ? instrumentAdapterFactory(rawAdapter, {
        recordMetrics: metricsEnabled,
        onQuery: recordQuery,
        slowQueryThresholdMs,
        onSlowQuery: opts.onSlowQuery,
        driver: 'pglite',
      })
    : rawAdapter;
  const prisma = new PrismaClient({ adapter });
  return {
    driver: 'pglite',
    pglite,
    prisma,
    close: async () => {
      await prisma.$disconnect();
      await pglite.close();
    },
  };
}
