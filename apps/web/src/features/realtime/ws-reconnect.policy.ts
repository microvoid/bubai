export type WsSessionProbeInput =
  | { networkError: true }
  | { status: number; hasUser: boolean };

export type WsSessionProbeDecision = 'unauthorized' | 'retry';

/**
 * Classify a `/api/auth/get-session` probe triggered after a WebSocket handshake
 * fails before opening (`!opened`).
 *
 * Only an explicit 401 or a 2xx response with no active user indicates that the
 * session has expired. Transient upstream/proxy failures (502/503/504 during a
 * rolling deploy, 429 rate-limits, network errors) must keep retrying with
 * backoff instead of permanently stopping reconnection.
 */
export function classifyWsSessionProbeResult(
  input: WsSessionProbeInput,
): WsSessionProbeDecision {
  if ('networkError' in input) return 'retry';
  if (input.status === 401) return 'unauthorized';
  if (input.status >= 200 && input.status < 300 && !input.hasUser) {
    return 'unauthorized';
  }
  return 'retry';
}
