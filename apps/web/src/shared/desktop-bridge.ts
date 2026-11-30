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
