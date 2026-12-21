import type { DesktopLabels, SupportedLocale } from '@bubai/i18n';

/**
 * Zero-dependency Tauri v2 desktop bridge for apps/web.
 * In pure browser environments every helper safely no-ops or returns null/empty.
 */

interface TauriInternals {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  unregisterCallback?: (id: number) => void;
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export type BridgeState = 'stopped' | 'starting' | 'running' | 'error';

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
  supported?: boolean;
  reason?: string | null;
  path?: string | null;
  version?: string | null;
}

export interface CliModelOption {
  id: string;
  label: string;
}

export type WorkspaceMode = 'local' | 'worktree' | 'worktree-auto';
export type ResponseStyle = 'concise' | 'balanced' | 'detailed';
export type DelegateVisibility = 'progress-only' | 'thread';

export interface LocalAgentConfig {
  id: string;
  name: string;
  cli: string;
  cwd: string;
  channel?: string | null;
  autoReply?: boolean;
  permission?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  workspaceMode?: WorkspaceMode | null;
  worktreeBase?: string | null;
  responseStyle?: ResponseStyle | null;
  delegateVisibility?: DelegateVisibility | null;
  kind?: 'direct' | 'pi' | null;
  origin?: string | null;
  provider?: string | null;
}

export interface AddLocalAgentRequest {
  name: string;
  cli: string;
  cwd: string;
  channel?: string;
  autoReply?: boolean;
  permission?: 'workspace-write' | 'read-only' | 'full-access';
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  workspaceMode?: WorkspaceMode;
  worktreeBase?: string;
  responseStyle?: ResponseStyle;
  delegateVisibility?: DelegateVisibility;
}

export interface DiscoveredCliBot {
  id: string;
  name: string;
  cli: string;
  cwd: string;
  serverUrl?: string | null;
  matchesCurrentServer: boolean;
  alreadyInDesktop: boolean;
  permission?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  workspaceMode?: WorkspaceMode | null;
  worktreeBase?: string | null;
  responseStyle?: ResponseStyle | null;
  delegateVisibility?: DelegateVisibility | null;
  kind?: 'direct' | 'pi' | null;
  origin?: string | null;
  provider?: string | null;
}

export interface CliBotDiscoveryResult {
  configPath: string;
  cliDaemonRunning: boolean;
  cliDaemonPid?: number | null;
  bots: DiscoveredCliBot[];
}

export interface ImportCliBotsRequest {
  botIds: string[];
  takeover: boolean;
}

export interface ImportCliBotsResult {
  importedCount: number;
  stoppedCliDaemon: boolean;
}

export interface DesktopNotificationRequest {
  title: string;
  body: string;
  route?: string;
}

export interface UpdaterCheckResult {
  enabled: boolean;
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

async function requiredInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await window.__TAURI_INTERNALS__!.invoke<T>(cmd, args);
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error(
      typeof error === 'string' && error.trim() ? error : `Desktop command "${cmd}" failed`,
    );
  }
}

export interface DesktopTrayUpdate {
  connectionState: 'connected' | 'disconnected';
  onlineAgents: number;
  pendingAsks: number;
  approvalRoute?: string;
}

export async function appTakePendingRoute(): Promise<string | null> {
  return requiredInvoke<string>('app_take_pending_route');
}

export async function appGetShortcut(): Promise<string | null> {
  return requiredInvoke<string>('app_get_shortcut');
}

export async function appSetShortcut(shortcut: string): Promise<string | null> {
  return requiredInvoke<string>('app_set_shortcut', { shortcut });
}

export async function appUpdateTray(req: DesktopTrayUpdate): Promise<void> {
  await requiredInvoke('app_update_tray', { req });
}

export async function setDesktopLocale(
  locale: SupportedLocale,
  labels?: DesktopLabels,
): Promise<void> {
  if (!isTauriDesktop()) return;
  await tauriInvoke('app_set_locale', {
    locale,
    labels: labels ?? null,
  });
}

export async function appNotificationPermission(request = false): Promise<'granted' | 'denied' | 'prompt' | null> {
  return requiredInvoke<'granted' | 'denied' | 'prompt'>('app_notification_permission', { request });
}

export async function authSaveToken(serverUrl: string, token: string, userId?: string): Promise<boolean> {
  const res = await tauriInvoke<boolean>('auth_save_token', { serverUrl, token, userId });
  return Boolean(res);
}

export async function authLoadToken(serverUrl: string): Promise<string | null> {
  return tauriInvoke<string | null>('auth_load_token', { serverUrl });
}

export async function authClearToken(serverUrl: string): Promise<boolean> {
  const res = await tauriInvoke<boolean>('auth_clear_token', { serverUrl });
  return Boolean(res);
}

export interface CliInstallStatus {
  installed: boolean;
  upToDate: boolean;
  path?: string | null;
  target?: string | null;
  sidecarPath?: string | null;
  conflictPath?: string | null;
}

export async function cliInstallStatus(): Promise<CliInstallStatus | null> {
  return tauriInvoke<CliInstallStatus>('cli_install_status');
}

export async function cliInstallToPath(): Promise<CliInstallStatus | null> {
  return requiredInvoke<CliInstallStatus>('cli_install_to_path');
}

export async function bridgeGetStatus(): Promise<BridgeStatus | null> {
  return requiredInvoke<BridgeStatus>('bridge_get_status');
}

export async function bridgeStart(): Promise<BridgeStatus | null> {
  return requiredInvoke<BridgeStatus>('bridge_start');
}

export async function bridgeStop(): Promise<BridgeStatus | null> {
  return requiredInvoke<BridgeStatus>('bridge_stop');
}

export async function bridgeRestart(): Promise<BridgeStatus | null> {
  return requiredInvoke<BridgeStatus>('bridge_restart');
}

export async function bridgeDetectClis(): Promise<DetectedCli[]> {
  return (await requiredInvoke<DetectedCli[]>('bridge_detect_clis')) ?? [];
}

export async function bridgeListCliModels(cli: string): Promise<CliModelOption[]> {
  return (await tauriInvoke<CliModelOption[]>('bridge_list_cli_models', { cli })) ?? [];
}

export async function bridgeListAgents(): Promise<LocalAgentConfig[]> {
  return (await requiredInvoke<LocalAgentConfig[]>('bridge_list_agents')) ?? [];
}

export async function bridgeAddAgent(req: AddLocalAgentRequest): Promise<LocalAgentConfig | null> {
  return requiredInvoke<LocalAgentConfig>('bridge_add_agent', { req });
}

export async function bridgeRemoveAgent(id: string): Promise<boolean> {
  return Boolean(await requiredInvoke<boolean>('bridge_remove_agent', { id }));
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
  return requiredInvoke<string | null>('app_pick_directory');
}

export async function updaterCheck(): Promise<UpdaterCheckResult | null> {
  return requiredInvoke<UpdaterCheckResult>('updater_check');
}

export async function updaterInstall(): Promise<boolean> {
  return Boolean(await requiredInvoke<boolean>('updater_install'));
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

export type DesktopEventCleanup = (() => void) & { ready: Promise<void> };

export function onDesktopEvent<T = unknown>(
  event: 'bridge:status' | 'deeplink:navigate' | 'notification:clicked' | 'updater:progress',
  handler: (payload: T) => void,
): DesktopEventCleanup {
  const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : undefined;
  if (!internals?.invoke || !internals.transformCallback) {
    return Object.assign(() => {}, { ready: Promise.resolve() });
  }
  let unlistenId: number | null = null;
  let disposed = false;
  const callbackId = internals.transformCallback((raw: unknown) => {
    if (disposed) return;
    const evt = raw as { payload?: T };
    handler((evt && 'payload' in evt ? evt.payload : raw) as T);
  });
  const ready = internals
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
  const dispose = () => {
    disposed = true;
    internals.unregisterCallback?.(callbackId);
    if (unlistenId !== null) {
      void internals.invoke('plugin:event|unlisten', { event, eventId: unlistenId }).catch(() => {});
    }
  };
  return Object.assign(dispose, { ready });
}


export interface DesktopBotmuxAgent {
  id: string;
  endpoint: string;
  botId: string;
  name: string;
  cwd: string | null;
  channel?: string;
  autoReply: boolean;
}
export interface AvailableBotmuxAgent {
  botId: string;
  name: string;
  cli: string;
  cwd: string | null;
  online: boolean;
}
export interface DesktopBotmuxListing {
  available: AvailableBotmuxAgent[];
  configured: DesktopBotmuxAgent[];
}
export async function bridgeListBotmuxAgents(endpoint: string, configuredOnly = false): Promise<DesktopBotmuxListing | null> {
  return requiredInvoke<DesktopBotmuxListing>('bridge_list_botmux_agents', { endpoint, configuredOnly });
}
export async function bridgeConnectBotmux(req: { endpoint: string; botId: string; channel?: string; autoReply?: boolean }): Promise<DesktopBotmuxAgent | null> {
  return requiredInvoke<DesktopBotmuxAgent>('bridge_connect_botmux', { req });
}
export async function bridgeRemoveBotmux(id: string): Promise<boolean> {
  return Boolean(await requiredInvoke<boolean>('bridge_remove_botmux', { id }));
}

export async function bridgeDiscoverCliBots(): Promise<CliBotDiscoveryResult | null> {
  return requiredInvoke<CliBotDiscoveryResult>('bridge_discover_cli_bots');
}

export async function bridgeImportCliBots(req: ImportCliBotsRequest): Promise<ImportCliBotsResult | null> {
  return requiredInvoke<ImportCliBotsResult>('bridge_import_cli_bots', { req });
}

export const BUBAI_DESKTOP_DOWNLOAD_URL = 'https://github.com/microvoid/bubai/releases/latest';

export interface WorkshopPreflightResult {
  id: string;
  type: 'binary' | 'command' | 'env';
  target: string;
  label: string;
  required: boolean;
  ok: boolean;
  output: string;
  hint: string;
}

export interface WorkshopApplyResult {
  ok: boolean;
  installationId: string;
  pluginId: string;
  name: string;
  driver: string;
  bin: string | null;
  workingDir: string;
  skills?: string[];
  hydrationSpecPath?: string;
  preflight: WorkshopPreflightResult[];
  registeredAgent: {
    externalId: string;
    name: string;
    cliId: string;
    workingDir: string;
    hydration?: Record<string, unknown>;
  } | null;
  activated: boolean;
  activationError: string | null;
  nextCommand?: string;
}

export function buildDesktopWorkshopDeepLink(params: {
  installationId?: string | null;
  pluginId?: string | null;
}): string {
  const query = new URLSearchParams();
  const installationId = params.installationId?.trim();
  const pluginId = params.pluginId?.trim();
  if (installationId) query.set('installation', installationId);
  if (pluginId) query.set('plugin', pluginId);
  const qs = query.toString();
  return qs ? `bubai://workshop?${qs}` : 'bubai://workshop';
}

export async function bridgeWorkshopApply(
  installationId: string,
  options?: { dryRun?: boolean },
): Promise<WorkshopApplyResult | null> {
  return requiredInvoke<WorkshopApplyResult>('bridge_workshop_apply', {
    installationId,
    dryRun: options?.dryRun ?? false,
  });
}

export interface UploadDiagnosticsResult {
  ticketId: string;
  uploadedBytes: number;
  uploadedAt: string;
}

export interface UploadDiagnosticsOptions {
  endpoint?: string;
  token?: string;
}

export async function uploadDiagnostics(
  options?: UploadDiagnosticsOptions,
): Promise<UploadDiagnosticsResult> {
  if (!isTauriDesktop()) {
    throw new Error('Diagnostics upload is only available in BubAI Desktop.');
  }
  const args: Record<string, unknown> = {};
  if (options?.endpoint?.trim()) {
    args.endpoint = options.endpoint.trim();
  }
  if (options?.token?.trim()) {
    args.token = options.token.trim();
  }
  const result = await requiredInvoke<UploadDiagnosticsResult>('upload_diagnostics', args);
  if (!result || !result.ticketId) {
    throw new Error('Desktop diagnostics upload returned an empty response.');
  }
  return result;
}
