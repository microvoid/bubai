import { isLocalTelemetryEndpoint } from './config';

export interface TelemetrySelfTestCrashResult {
  eventId: string | null;
  message: string;
}

export interface TelemetryPreviewProbe {
  (tag?: string): TelemetrySelfTestCrashResult;
  triggerTelemetrySelfTestCrash: (tag?: string) => TelemetrySelfTestCrashResult;
  triggerUnhandledCrash: (tag?: string) => void;
}

declare global {
  interface Window {
    __bubaiTelemetryPreviewProbe?: TelemetryPreviewProbe;
  }
}

type CaptureExceptionFn = (
  error: unknown,
  extra?: Record<string, unknown>,
) => string | null;

let captureExceptionImpl: CaptureExceptionFn = () => null;

export function setCrashProbeCaptureException(fn: CaptureExceptionFn): void {
  captureExceptionImpl = fn;
}

/**
 * Independent TypeScript probe function used exclusively during local/preview
 * E2E verification to emit a real minified stack frame that resolves back to
 * this TypeScript source line via hidden SourceMaps in private R2.
 */
export function triggerTelemetrySelfTestCrash(
  tag = 'preview-e2e',
): TelemetrySelfTestCrashResult {
  const safeTag = typeof tag === 'string' && tag.trim() ? tag.trim() : 'preview-e2e';
  const error = new Error(`[bubai-telemetry-self-test] ${safeTag}`);
  const eventId = captureExceptionImpl(error, {
    probe: true,
    probe_tag: safeTag,
  });
  return {
    eventId,
    message: error.message,
  };
}

function triggerUnhandledCrash(tag = 'preview-e2e'): void {
  const safeTag = typeof tag === 'string' && tag.trim() ? tag.trim() : 'preview-e2e';
  window.setTimeout(() => {
    throw new Error(`[bubai-telemetry-self-test-unhandled] ${safeTag}`);
  }, 0);
}

/**
 * Mounts `window.__bubaiTelemetryPreviewProbe` ONLY when the configured
 * telemetry endpoint points to `127.0.0.1` or `localhost`.
 * Never mounted on production domains.
 */
export function maybeMountPreviewCrashProbe(endpoint: string): boolean {
  if (typeof window === 'undefined') return false;
  if (!isLocalTelemetryEndpoint(endpoint)) {
    return false;
  }

  const probe: TelemetryPreviewProbe = Object.assign(
    (tag?: string) => triggerTelemetrySelfTestCrash(tag),
    {
      triggerTelemetrySelfTestCrash,
      triggerUnhandledCrash,
    },
  );
  window.__bubaiTelemetryPreviewProbe = probe;
  return true;
}
