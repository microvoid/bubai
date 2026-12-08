import { describe, expect, test } from 'bun:test';
import {
  BLOCKED_POSTHOG_EVENTS,
  TELEMETRY_BUSINESS_EVENTS,
  isAllowedPosthogSystemEvent,
  isBlockedPosthogEvent,
  isKnownTelemetryEvent,
  isTelemetryBusinessEvent,
  type TelemetryEventPropsMap,
} from './events.js';
import { createPosthogBrowserPreset } from './presets.js';

describe('telemetry event contract', () => {
  test('registers web_vital and page_load_timing as known business events', () => {
    expect(TELEMETRY_BUSINESS_EVENTS).toContain('web_vital');
    expect(TELEMETRY_BUSINESS_EVENTS).toContain('page_load_timing');

    for (const eventName of ['web_vital', 'page_load_timing'] as const) {
      expect(isTelemetryBusinessEvent(eventName)).toBe(true);
      expect(isKnownTelemetryEvent(eventName)).toBe(true);
      expect(isAllowedPosthogSystemEvent(eventName)).toBe(false);
      expect(isBlockedPosthogEvent(eventName)).toBe(false);
    }
  });

  test('keeps noisy PostHog $web_vitals blocked while allowing custom performance events', () => {
    expect(BLOCKED_POSTHOG_EVENTS).toContain('$web_vitals');
    expect(isBlockedPosthogEvent('$web_vitals')).toBe(true);
    expect(isTelemetryBusinessEvent('$web_vitals')).toBe(false);
    expect(isKnownTelemetryEvent('$web_vitals')).toBe(false);

    const preset = createPosthogBrowserPreset({ apiHost: 'https://telemetry.bubai.app' });
    expect(preset.before_send({ event: '$web_vitals', properties: {} })).toBeNull();

    const webVitalProps: TelemetryEventPropsMap['web_vital'] = {
      name: 'LCP',
      value: 1234.56,
      rating: 'good',
      delta: 12.34,
      navigation_type: 'navigate',
      pathname: '/c/:id',
    };
    const webVitalOut = preset.before_send({
      event: 'web_vital',
      properties: webVitalProps,
    });
    expect(webVitalOut).not.toBeNull();
    expect(webVitalOut?.event).toBe('web_vital');
    expect(webVitalOut?.properties?.name).toBe('LCP');

    const timingProps: TelemetryEventPropsMap['page_load_timing'] = {
      ttfb_ms: 85.12,
      dom_content_loaded_ms: 420.5,
      load_ms: 910.25,
      transfer_size: 128400,
      navigation_type: 'navigate',
      pathname: '/c/:id',
    };
    const timingOut = preset.before_send({
      event: 'page_load_timing',
      properties: timingProps,
    });
    expect(timingOut).not.toBeNull();
    expect(timingOut?.event).toBe('page_load_timing');
    expect(timingOut?.properties?.ttfb_ms).toBe(85.12);
  });
});
