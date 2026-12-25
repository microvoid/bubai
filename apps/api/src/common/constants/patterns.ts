export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const REPLY_MODES = [
  'follow_source',
  'always_thread',
  'always_channel',
  'thread_with_channel_link',
] as const;

export type ReplyMode = (typeof REPLY_MODES)[number];

export const BOT_TURN_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'interrupted',
  'timeout',
  'dispatch_failed',
] as const;

export const BOTMUX_TRIGGER_SUMMARY_PREFIX = 'triggerId: ';
export const DEFAULT_MAX_AGENT_MENTION_HOPS = 50;
export const MAX_CHANNEL_AGENT_MENTION_HOPS = 200;
export const THREAD_REPLY_PREVIEW_LIMIT = 5;
export const BOTMUX_RESULT_POLL_MS = 2000;
export const UNTRACKED_TURN_EXPIRATION_POLL_MS = 30_000;
export const BOTMUX_RESULT_GRACE_MS = 10_000;
export const SETTLEMENT_TX_OPTIONS = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;
