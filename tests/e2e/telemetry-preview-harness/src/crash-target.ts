/**
 * Dedicated crash site module for Phase 1 Chrome E2E SourceMap symbolication verification.
 * After Vite builds with `sourcemap: 'hidden'`, throwing from `triggerPreviewSentryError`
 * produces a minified stack frame that `apps/telemetry` symbolicates back to this exact file.
 */
export function triggerPreviewSentryError(turnId: string): never {
  const err = new Error(
    `BubAI preview intentional crash (turn=${turnId}) Bearer secret_preview_bearer /Users/bytedance/preview-secret.ts`,
  );
  err.name = 'PreviewTelemetryCrashError';
  throw err;
}
