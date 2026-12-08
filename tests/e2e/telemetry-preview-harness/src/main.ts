import * as Sentry from '@sentry/browser';
import posthog from 'posthog-js/dist/module.no-external';
import {
  type PosthogEventLike,
  createPosthogBrowserPreset,
  createSentryClientPreset,
  generateRequestId,
  generateTraceparent,
} from '@bubai/telemetry';
import { triggerPreviewSentryError } from './crash-target.js';

interface HarnessRuntimeConfig {
  endpoint: string;
  sentryKey: string;
  posthogKey: string;
  release: string;
  turnId: string;
  distinctId: string;
}

declare global {
  interface Window {
    __TELEMETRY_CONFIG__?: Partial<HarnessRuntimeConfig>;
  }
}

function resolveRuntimeConfig(): HarnessRuntimeConfig {
  const params = new URLSearchParams(window.location.search);
  const winCfg = window.__TELEMETRY_CONFIG__ ?? {};
  const defaultRun = Math.random().toString(36).slice(2, 10);

  return {
    endpoint:
      params.get('endpoint') ||
      winCfg.endpoint ||
      import.meta.env.VITE_TELEMETRY_URL ||
      window.location.origin,
    sentryKey:
      params.get('sentryKey') ||
      winCfg.sentryKey ||
      import.meta.env.VITE_SENTRY_KEY ||
      'preview_web_key',
    posthogKey:
      params.get('posthogKey') ||
      winCfg.posthogKey ||
      import.meta.env.VITE_POSTHOG_KEY ||
      'phc_bubai_preview',
    release:
      params.get('release') ||
      winCfg.release ||
      import.meta.env.VITE_TELEMETRY_RELEASE ||
      'bubai-preview-harness@0.1.0',
    turnId: params.get('turnId') || winCfg.turnId || `turn_chrome_${defaultRun}`,
    distinctId: params.get('distinctId') || winCfg.distinctId || `usr_chrome_${defaultRun}`,
  };
}

const cfg = resolveRuntimeConfig();
const requestId = generateRequestId();
const traceparent = generateTraceparent();

const state: Record<string, unknown> = {
  ready: false,
  endpoint: cfg.endpoint,
  release: cfg.release,
  turnId: cfg.turnId,
  distinctId: cfg.distinctId,
  requestId,
  traceparent,
  sentryTriggered: false,
  sentryEventId: null,
  posthogTriggered: false,
};

const statusEl = document.getElementById('telemetry-status');
function renderStatus(): void {
  if (statusEl) {
    statusEl.textContent = JSON.stringify(state, null, 2);
  }
}

// 1. Initialize real @sentry/browser with minimal @bubai/telemetry preset (zero Replay / Tracing)
const sentryPreset = createSentryClientPreset({
  endpoint: cfg.endpoint,
  key: cfg.sentryKey,
  app: 'web',
  projectId: 1,
  release: cfg.release,
  environment: 'preview',
});

Sentry.init({
  dsn: sentryPreset.dsn,
  enabled: sentryPreset.enabled,
  release: sentryPreset.release,
  environment: sentryPreset.environment,
  tracesSampleRate: sentryPreset.tracesSampleRate,
  sendClientReports: sentryPreset.sendClientReports,
  attachStacktrace: sentryPreset.attachStacktrace,
  maxBreadcrumbs: sentryPreset.maxBreadcrumbs,
  beforeSend(event, hint) {
    return sentryPreset.beforeSend(event as never, hint) as typeof event | null;
  },
  beforeBreadcrumb(breadcrumb, hint) {
    return sentryPreset.beforeBreadcrumb(breadcrumb as never, hint) as typeof breadcrumb | null;
  },
});

Sentry.setUser({ id: cfg.distinctId });
Sentry.setTag('app', 'web');
Sentry.setTag('turn_id', cfg.turnId);

// 2. Initialize real posthog-js/dist/module.no-external with zero external script loading
const posthogPreset = createPosthogBrowserPreset({
  apiHost: cfg.endpoint,
  capturePageview: true,
  persistence: 'localStorage',
});

posthog.init(cfg.posthogKey, {
  api_host: posthogPreset.api_host,
  autocapture: posthogPreset.autocapture,
  capture_pageview: posthogPreset.capture_pageview,
  capture_pageleave: posthogPreset.capture_pageleave,
  capture_performance: posthogPreset.capture_performance,
  capture_dead_clicks: posthogPreset.capture_dead_clicks,
  capture_exceptions: posthogPreset.capture_exceptions,
  disable_session_recording: posthogPreset.disable_session_recording,
  disable_surveys: posthogPreset.disable_surveys,
  disable_external_dependency_loading: posthogPreset.disable_external_dependency_loading,
  enable_heatmaps: posthogPreset.enable_heatmaps,
  advanced_disable_decide: posthogPreset.advanced_disable_decide,
  advanced_disable_feature_flags: posthogPreset.advanced_disable_feature_flags,
  advanced_disable_feature_flags_on_first_load:
    posthogPreset.advanced_disable_feature_flags_on_first_load,
  advanced_disable_toolbar_metrics: posthogPreset.advanced_disable_toolbar_metrics,
  persistence: posthogPreset.persistence,
  before_send: (event) =>
    posthogPreset.before_send(event as unknown as PosthogEventLike) as unknown as typeof event | null,
});

state.ready = true;
renderStatus();

// Wire buttons
document.getElementById('trigger-sentry-error-btn')?.addEventListener('click', async () => {
  try {
    triggerPreviewSentryError(cfg.turnId);
  } catch (err) {
    const eventId = Sentry.captureException(err, {
      extra: {
        turn_id: cfg.turnId,
        request_id: requestId,
        traceparent,
        message_content: 'preview_private_chat_must_be_redacted',
        localPath: '/Users/bytedance/Projects/github/bubai/secret.ts',
      },
    });
    await Sentry.flush(5000);
    state.sentryTriggered = true;
    state.sentryEventId = eventId;
    renderStatus();
  }
});

document.getElementById('trigger-posthog-event-btn')?.addEventListener('click', () => {
  posthog.identify(cfg.distinctId, { auth_method: 'email' });
  posthog.capture('message_sent', {
    channel_visibility: 'public',
    has_attachments: false,
    attachment_count: 0,
    mentions_agent: true,
    rtt_ms: 42,
    turn_id: cfg.turnId,
    request_id: requestId,
    prompt: 'preview_prompt_must_be_redacted',
  });
  // Deliberately attempt blocked event to confirm client + gateway filtering
  posthog.capture('$autocapture', { should_be_dropped: true });
  state.posthogTriggered = true;
  renderStatus();
});
