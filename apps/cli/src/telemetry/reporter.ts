import { createHash } from 'node:crypto';
import os from 'node:os';
import { PostHog } from 'posthog-node';
import { isBlockedPosthogEvent } from '@bubai/telemetry/events';
import { createPosthogNodePreset } from '@bubai/telemetry/presets';
import { sanitizePosthogEvent, sanitizeString } from '@bubai/telemetry/sanitize';
import { version as pkgVersion } from '../../package.json';
import { loadCliConfig } from '../config';

export const DEFAULT_TELEMETRY_ENDPOINT = 'https://telemetry.bubai.app';
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;

declare const __BUBAI_TELEMETRY_POSTHOG_KEY__: string | undefined;
declare const __BUBAI_TELEMETRY_ENDPOINT__: string | undefined;

function readCompileTimePosthogKey(): string {
  return typeof __BUBAI_TELEMETRY_POSTHOG_KEY__ === 'string'
    ? __BUBAI_TELEMETRY_POSTHOG_KEY__.trim()
    : '';
}

function readCompileTimeEndpoint(): string {
  return typeof __BUBAI_TELEMETRY_ENDPOINT__ === 'string'
    ? __BUBAI_TELEMETRY_ENDPOINT__.trim()
    : '';
}

let posthogClient: PostHog | null = null;
let cachedAnonymousDistinctId: string | null = null;

export function isCliTelemetryDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.BUBAI_TELEMETRY_DISABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveCliTelemetryPosthogKey(
  env: NodeJS.ProcessEnv = process.env,
  compileFallback = readCompileTimePosthogKey(),
): string {
  return env.BUBAI_TELEMETRY_POSTHOG_KEY?.trim() || compileFallback.trim() || '';
}

export function resolveCliTelemetryEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  compileFallback = readCompileTimeEndpoint(),
): string {
  const raw = env.BUBAI_TELEMETRY_ENDPOINT?.trim() || compileFallback.trim();
  const base = raw || DEFAULT_TELEMETRY_ENDPOINT;
  return base.replace(/\/+$/, '');
}

function getAnonymousDistinctId(): string {
  if (cachedAnonymousDistinctId) return cachedAnonymousDistinctId;
  try {
    const seed = `${os.hostname()}:${os.userInfo().username}:${process.platform}:${process.arch}`;
    cachedAnonymousDistinctId = `cli:${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
  } catch {
    cachedAnonymousDistinctId = 'cli:anonymous';
  }
  return cachedAnonymousDistinctId;
}

function resolveDistinctId(distinctId?: string): string {
  const explicit = distinctId?.trim();
  if (explicit) return sanitizeString(explicit, 128);
  try {
    const configuredUserId = loadCliConfig().userId?.trim();
    if (configuredUserId) return sanitizeString(configuredUserId, 128);
  } catch {
    /* ignore config load errors */
  }
  return getAnonymousDistinctId();
}

function getOrCreatePosthogClient(): PostHog | null {
  if (isCliTelemetryDisabled()) return null;
  if (posthogClient) return posthogClient;

  const apiKey = resolveCliTelemetryPosthogKey();
  if (!apiKey) return null;

  const endpoint = resolveCliTelemetryEndpoint();
  const preset = createPosthogNodePreset({
    host: endpoint,
    disabled: false,
  });

  try {
    posthogClient = new PostHog(apiKey, {
      host: preset.host,
      disabled: preset.disabled,
      flushAt: preset.flushAt,
      flushInterval: preset.flushInterval,
      disableGeoip: preset.disableGeoip,
    });
    return posthogClient;
  } catch {
    return null;
  }
}

export function hasActiveCliTelemetryClient(): boolean {
  return posthogClient !== null;
}

export function trackCliEvent(
  event: string,
  properties: Record<string, unknown> = {},
  distinctId?: string,
): void {
  if (isCliTelemetryDisabled()) return;
  if (!event || isBlockedPosthogEvent(event)) return;

  const client = getOrCreatePosthogClient();
  if (!client) return;

  try {
    const rawTurnId =
      typeof properties.turn_id === 'string' && properties.turn_id.trim()
        ? properties.turn_id.trim()
        : typeof properties['bubai.turn_id'] === 'string' && properties['bubai.turn_id'].trim()
          ? properties['bubai.turn_id'].trim()
          : undefined;

    const mergedProperties: Record<string, unknown> = {
      ...properties,
      $lib: 'bubai-cli',
      $lib_version: process.env.BUBAI_TEST_CLI_VERSION || pkgVersion,
      $os: process.platform,
      ...(rawTurnId ? { 'bubai.turn_id': rawTurnId } : {}),
    };

    const sanitized = sanitizePosthogEvent({
      event,
      distinct_id: resolveDistinctId(distinctId),
      properties: mergedProperties,
    });

    client.capture({
      distinctId: sanitized.distinct_id || getAnonymousDistinctId(),
      event: sanitized.event,
      properties: sanitized.properties ?? {},
    });
  } catch {
    /* Silent fallback: telemetry must never break CLI execution */
  }
}

function withTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolve) => {
    timer = setTimeout(() => resolve(), Math.max(50, timeoutMs));
    timer.unref?.();
    promise.then(
      () => {
        if (timer) clearTimeout(timer);
        resolve();
      },
      () => {
        if (timer) clearTimeout(timer);
        resolve();
      },
    );
  });
}

export async function flushCliTelemetry(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  const client = posthogClient;
  if (!client) return;
  try {
    await withTimeout(client.flush(), timeoutMs);
  } catch {
    /* ignore flush errors */
  }
}

export async function shutdownCliTelemetry(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  const client = posthogClient;
  posthogClient = null;
  if (!client) return;
  try {
    await withTimeout(client.shutdown(timeoutMs), timeoutMs);
  } catch {
    /* ignore shutdown errors */
  }
}
