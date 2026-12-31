export const ALLOWED_POSTHOG_SYSTEM_EVENTS = [
  '$identify',
  '$pageview',
  '$screen',
] as const;

export type AllowedPosthogSystemEvent = (typeof ALLOWED_POSTHOG_SYSTEM_EVENTS)[number];

export const BLOCKED_POSTHOG_EVENTS = [
  '$autocapture',
  '$rageclick',
  '$dead_click',
  '$snapshot',
  '$web_vitals',
  '$pageleave',
] as const;

export type BlockedPosthogEvent = (typeof BLOCKED_POSTHOG_EVENTS)[number];

export const TELEMETRY_BUSINESS_EVENTS = [
  'app_opened',
  'onboarding_started',
  'onboarding_step_completed',
  'onboarding_skipped',
  'message_sent',
  'media_upload_completed',
  'agent_turn_started',
  'agent_turn_finished',
  'turn_failover_triggered',
  'coalesced_followup_dropped',
  'local_agent_added',
  'local_agent_removed',
  'bridge_state_changed',
  'desktop_update_checked',
  'desktop_update_installed',
  'push_notification_opened',
  'web_vital',
  'page_load_timing',
] as const;

export type TelemetryBusinessEventName = (typeof TELEMETRY_BUSINESS_EVENTS)[number];

export interface TelemetryEventPropsMap {
  // System events (PostHog standard)
  $identify: {
    $anon_distinct_id?: string;
    auth_method?: 'email' | 'oauth' | 'qr' | (string & {});
    $set?: Record<string, unknown>;
    $set_once?: Record<string, unknown>;
  };
  $pageview: {
    $current_url?: string;
    $pathname?: string;
    $referrer?: string;
  };
  $screen: {
    $screen_name: string;
  };

  // Launch & auth
  app_opened: {
    cold_start_ms?: number;
    is_authenticated: boolean;
  };

  // Onboarding
  onboarding_started: {
    source: 'first_launch' | 'replay';
  };
  onboarding_step_completed: {
    step: 'import' | 'create' | (string & {});
    imported_count?: number;
    duration_ms?: number;
  };
  onboarding_skipped: {
    step: string;
  };

  // Chat & media
  message_sent: {
    channel_visibility?: 'public' | 'private' | 'dm' | 'group_dm' | (string & {});
    has_attachments: boolean;
    attachment_count: number;
    mentions_agent: boolean;
    rtt_ms?: number;
  };
  media_upload_completed: {
    mime_group: 'image' | 'video' | 'audio' | 'file';
    size_bytes: number;
    duration_ms: number;
    ok: boolean;
    error_code?: string;
  };

  // Agent turns
  agent_turn_started: {
    turn_id: string;
    cli_id?: string;
    adapter_type?: string;
    trigger_mode?: string;
  };
  agent_turn_finished: {
    turn_id: string;
    cli_id?: string;
    adapter_type?: string;
    status: 'completed' | 'failed' | 'timeout' | 'cancelled';
    duration_ms: number;
    artifact_count?: number;
    error_code?: string;
    error_class?: string;
    failure_phase?: string;
    used_fallback?: boolean;
  };
  turn_failover_triggered: {
    turn_id: string;
    from_cli_id: string;
    to_cli_id: string;
    error_code: string;
    cooldown_hit?: boolean;
    capability_gap?: boolean;
  };
  coalesced_followup_dropped: {
    cli_id?: string;
    status?: number;
    error_code: string;
    dropped_count: number;
  };

  // Desktop & CLI bridge
  local_agent_added: {
    cli_id: string;
    has_channel_binding?: boolean;
  };
  local_agent_removed: {
    cli_id: string;
  };
  bridge_state_changed: {
    from_state: string;
    to_state: string;
    online_agents?: number;
    reconnect_attempt?: number;
  };
  desktop_update_checked: {
    current_version: string;
    latest_version?: string;
    available: boolean;
  };
  desktop_update_installed: {
    from_version: string;
    to_version: string;
    duration_ms?: number;
    ok: boolean;
  };

  // Mobile
  push_notification_opened: {
    notification_type: 'mention' | 'dm' | 'reminder' | (string & {});
  };

  // Performance
  web_vital: {
    name: 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB';
    value: number;
    rating: 'good' | 'needs-improvement' | 'poor';
    delta?: number;
    navigation_type?: string;
    pathname?: string;
  };
  page_load_timing: {
    ttfb_ms?: number;
    dom_content_loaded_ms?: number;
    load_ms?: number;
    transfer_size?: number;
    navigation_type?: string;
    pathname?: string;
  };
}

export type TelemetryEventName = keyof TelemetryEventPropsMap;

const ALLOWED_SYSTEM_SET: ReadonlySet<string> = new Set(ALLOWED_POSTHOG_SYSTEM_EVENTS);
const BLOCKED_EVENT_SET: ReadonlySet<string> = new Set(BLOCKED_POSTHOG_EVENTS);
const BUSINESS_EVENT_SET: ReadonlySet<string> = new Set(TELEMETRY_BUSINESS_EVENTS);

export function isAllowedPosthogSystemEvent(eventName: string): eventName is AllowedPosthogSystemEvent {
  return ALLOWED_SYSTEM_SET.has(eventName);
}

export function isBlockedPosthogEvent(eventName: string): eventName is BlockedPosthogEvent {
  return BLOCKED_EVENT_SET.has(eventName);
}

export function isTelemetryBusinessEvent(eventName: string): eventName is TelemetryBusinessEventName {
  return BUSINESS_EVENT_SET.has(eventName);
}

export function isKnownTelemetryEvent(eventName: string): eventName is TelemetryEventName {
  return ALLOWED_SYSTEM_SET.has(eventName) || BUSINESS_EVENT_SET.has(eventName);
}
