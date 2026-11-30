/**
 * Zero-dependency Tauri v2 desktop bridge for apps/web.
 * In pure browser environments every helper safely no-ops or returns null/empty.
 */

interface TauriInternals {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export type BridgeState = 'stopped' | 'starting' | 'running' | 'external_cli' | 'error';

export interface BridgeStatus {
  state: BridgeState;
  pid?: number | null;
  serverUrl?: string | null;
  lastError?: string | null;
  restartCount: number;
  onlineAgents: number;
  logs: string[];
}

export interface DetectedCli {
  id: string;
  name: string;
  installed: boolean;
  path?: string | null;
  version?: string | null;
}

export interface LocalAgentConfig {
  id: string;
  name: string;
  cli: string;
  cwd: string;
  channel?: string | null;
  autoReply?: boolean;
}

export interface AddLocalAgentRequest {
  name: string;
  cli: string;
  cwd: string;
  channel?: string;
  autoReply?: boolean;
}

export interface DesktopNotificationRequest {
  title: string;
  body: string;
  route?: string;
}

export interface UpdaterCheckResult {
  available: boolean;
  version?: string | null;
  notes?: string | null;
}

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await window.__TAURI_INTERNALS__!.invoke<T>(cmd, args);
  } catch (error) {
    console.warn(`[DesktopBridge] invoke("${cmd}") failed:`, error);
    return null;
  }
}

export async function authSaveToken(serverUrl: string, token: string): Promise<boolean> {
  const res = await tauriInvoke<boolean>('auth_save_token', { serverUrl, token });
  return Boolean(res);
}

export async function authLoadToken(serverUrl: string): Promise<string | null> {
  return tauriInvoke<string | null>('auth_load_token', { serverUrl });
}

export async function authClearToken(serverUrl: string): Promise<boolean> {
  const res = await tauriInvoke<boolean>('auth_clear_token', { serverUrl });
  return Boolean(res);
}

export async function bridgeGetStatus(): Promise<BridgeStatus | null> {
  return tauriInvoke<BridgeStatus>('bridge_get_status');
}

export async function bridgeStart(): Promise<BridgeStatus | null> {
  return tauriInvoke<BridgeStatus>('bridge_start');
}

export async function bridgeStop(): Promise<BridgeStatus | null> {
  return tauriInvoke<BridgeStatus>('bridge_stop');
}

export async function bridgeRestart(): Promise<BridgeStatus | null> {
  return tauriInvoke<BridgeStatus>('bridge_restart');
}

export async function bridgeTakeover(): Promise<BridgeStatus | null> {
  return tauriInvoke<BridgeStatus>('bridge_takeover');
}

export async function bridgeDetectClis(): Promise<DetectedCli[]> {
  return (await tauriInvoke<DetectedCli[]>('bridge_detect_clis')) ?? [];
}

export async function bridgeListAgents(): Promise<LocalAgentConfig[]> {
  return (await tauriInvoke<LocalAgentConfig[]>('bridge_list_agents')) ?? [];
}

export async function bridgeAddAgent(req: AddLocalAgentRequest): Promise<LocalAgentConfig | null> {
  return tauriInvoke<LocalAgentConfig>('bridge_add_agent', { req });
}

export async function bridgeRemoveAgent(id: string): Promise<boolean> {
  return Boolean(await tauriInvoke<boolean>('bridge_remove_agent', { id }));
}

export async function appSetBadge(count: number): Promise<void> {
  if (!isTauriDesktop()) return;
  await tauriInvoke('app_set_badge', { count: Math.max(0, Math.floor(count)) });
}

export async function appNotify(req: DesktopNotificationRequest): Promise<void> {
  if (!isTauriDesktop()) return;
  await tauriInvoke('app_notify', { req });
}

export async function appPickDirectory(): Promise<string | null> {
  return tauriInvoke<string | null>('app_pick_directory');
}

export async function updaterCheck(): Promise<UpdaterCheckResult | null> {
  return tauriInvoke<UpdaterCheckResult>('updater_check');
}

export async function updaterInstall(): Promise<boolean> {
  return Boolean(await tauriInvoke<boolean>('updater_install'));
}

interface NativeHttpFetchResponse {
  status: number;
  headers: Array<[string, string]>;
  bodyBase64: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Native Rust `reqwest` fetch transport (Buzz-style) for Tauri WKWebView.
 * Bypasses browser CORS/ITP restrictions and preserves headers like `set-auth-token`.
 */
export async function desktopFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (!isTauriDesktop()) {
    return fetch(input, init);
  }
  const req = new Request(input, init);
  if (req.signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  const headers: Array<[string, string]> = [];
  req.headers.forEach((value, key) => {
    headers.push([key, value]);
  });

  let bodyBase64: string | undefined;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 0) {
      bodyBase64 = bytesToBase64(new Uint8Array(buf));
    }
  }

  const invokePromise = window.__TAURI_INTERNALS__!.invoke<NativeHttpFetchResponse>('http_fetch', {
    req: {
      url: req.url,
      method: req.method,
      headers,
      bodyBase64,
    },
  });

  const nativeResp = req.signal
    ? await new Promise<NativeHttpFetchResponse>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
        invokePromise.then(
          (val) => {
            req.signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            req.signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      })
    : await invokePromise;

  const responseHeaders = new Headers();
  for (const [k, v] of nativeResp.headers) {
    try {
      responseHeaders.append(k, v);
    } catch {
      // ignore invalid header names
    }
  }

  const bodyBytes = base64ToBytes(nativeResp.bodyBase64);
  const body =
    nativeResp.status === 204 || nativeResp.status === 304 || bodyBytes.byteLength === 0
      ? null
      : (bodyBytes.buffer as ArrayBuffer);
  return new Response(body, {
    status: nativeResp.status,
    headers: responseHeaders,
  });
}

export function onDesktopEvent<T = unknown>(
  event: 'bridge:status' | 'bridge:log' | 'deeplink:navigate' | 'notification:clicked' | 'updater:progress',
  handler: (payload: T) => void,
): () => void {
  const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : undefined;
  if (!internals?.invoke || !internals.transformCallback) {
    return () => {};
  }
  let unlistenId: number | null = null;
  let disposed = false;
  const callbackId = internals.transformCallback((raw: unknown) => {
    const evt = raw as { payload?: T };
    handler((evt && 'payload' in evt ? evt.payload : raw) as T);
  });
  void internals
    .invoke<number>('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler: callbackId,
    })
    .then((id) => {
      if (disposed) {
        void internals.invoke('plugin:event|unlisten', { event, eventId: id }).catch(() => {});
      } else {
        unlistenId = id;
      }
    })
    .catch(() => {});
  return () => {
    disposed = true;
    if (unlistenId !== null) {
      void internals.invoke('plugin:event|unlisten', { event, eventId: unlistenId }).catch(() => {});
    }
  };
}
