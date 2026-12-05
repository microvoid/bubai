import { createAuthClient } from 'better-auth/react';
import {
  deviceAuthorizationClient,
  emailOTPClient,
  organizationClient,
} from 'better-auth/client/plugins';
import {
  authClearToken,
  authLoadToken,
  authSaveToken,
  bridgeStart,
  bridgeStop,
  desktopFetch,
  isTauriDesktop,
} from '../../shared/desktop-bridge';

import { DesktopBridgeSession } from './desktop-session';
import { normalizeServerUrl } from './server-url';
export { normalizeServerUrl } from './server-url';

const SERVER_URL_STORAGE_KEY = 'bubai:server_url';
const BEARER_TOKEN_STORAGE_PREFIX = 'bubai:bearer_token:';
const DEFAULT_DESKTOP_SERVER_URL = 'https://bubai.app';

function resolveInitialServerHttp(): string {
  if (typeof window !== 'undefined' && isTauriDesktop()) {
    try {
      const saved = window.localStorage.getItem(SERVER_URL_STORAGE_KEY);
      if (saved && /^https?:\/\//i.test(saved.trim())) {
        return normalizeServerUrl(saved);
      }
    } catch {
      // ignore storage errors
    }
    const envUrl = import.meta.env.VITE_SERVER_URL?.trim();
    if (envUrl && /^https?:\/\//i.test(envUrl)) {
      try { return normalizeServerUrl(envUrl); } catch { /* fall back to the public server */ }
    }
    return DEFAULT_DESKTOP_SERVER_URL;
  }
  return import.meta.env.VITE_SERVER_URL !== undefined
    ? import.meta.env.VITE_SERVER_URL || window.location.origin
    : import.meta.env.PROD
      ? window.location.origin
      : 'http://localhost:4000';
}

export const AUTH_SERVER_HTTP = resolveInitialServerHttp();

const cachedDesktopBearerTokens = new Map<string, string | null>();
const persistedDesktopBearerTokens = new Map<string, string | null>();
let tokenGeneration = 0;
let credentialWrite: Promise<void> = Promise.resolve();
const desktopSession = new DesktopBridgeSession(async () => {
  if (!await bridgeStop()) throw new Error('无法停止本地 Bridge，请重试');
});

function tokenStorageKey(serverUrl: string): string {
  return `${BEARER_TOKEN_STORAGE_PREFIX}${normalizeServerUrl(serverUrl)}`;
}

export function getDesktopBearerToken(serverUrl = AUTH_SERVER_HTTP): string | null {
  if (typeof window === 'undefined' || !isTauriDesktop()) return null;
  const server = normalizeServerUrl(serverUrl);
  if (cachedDesktopBearerTokens.has(server)) return cachedDesktopBearerTokens.get(server) ?? null;
  let token: string | null = null;
  try { token = window.localStorage.getItem(tokenStorageKey(server)); } catch { /* memory-only storage */ }
  cachedDesktopBearerTokens.set(server, token);
  return token;
}

export function setDesktopBearerToken(token: string | null, serverUrl = AUTH_SERVER_HTTP): Promise<void> {
  if (typeof window === 'undefined' || !isTauriDesktop()) return Promise.resolve();
  const server = normalizeServerUrl(serverUrl);
  const normalized = token?.trim() || null;
  cachedDesktopBearerTokens.set(server, normalized);
  if (!normalized) tokenGeneration += 1;
  try {
    const key = tokenStorageKey(server);
    if (normalized) window.localStorage.setItem(key, normalized);
    else window.localStorage.removeItem(key);
  } catch { /* Local credential store persistence still runs if browser storage is unavailable. */ }
  credentialWrite = credentialWrite.catch(() => {}).then(async () => {
    if (normalized && persistedDesktopBearerTokens.get(server) === normalized) return;
    const saved = normalized ? await authSaveToken(server, normalized) : await authClearToken(server);
    if (!saved) throw new Error('无法保存桌面登录凭据，请检查本地应用数据目录权限后重试');
    persistedDesktopBearerTokens.set(server, normalized);
  });
  return credentialWrite;
}

export async function hydrateDesktopBearerToken(serverUrl = AUTH_SERVER_HTTP): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  const server = normalizeServerUrl(serverUrl);
  const generation = tokenGeneration;
  const fromStore = await authLoadToken(server);
  if (generation !== tokenGeneration) return getDesktopBearerToken(server);
  if (fromStore) {
    cachedDesktopBearerTokens.set(server, fromStore);
    try { window.localStorage.setItem(tokenStorageKey(server), fromStore); } catch { /* memory-only */ }
    return fromStore;
  }
  return getDesktopBearerToken(server);
}

let lastSyncedUserId: string | null = null;

async function resolveDesktopBridgeToken(): Promise<string | null> {
  await credentialWrite.catch(() => {});
  let token = getDesktopBearerToken() ?? await hydrateDesktopBearerToken();
  if (token) return token;
  try {
    await desktopAuthFetch(`${AUTH_SERVER_HTTP}/api/auth/get-session`, { credentials: 'include' });
    await credentialWrite.catch(() => {});
    token = getDesktopBearerToken();
  } catch {
    // Ignore transient session fetch errors; caller handles missing token.
  }
  return token;
}

export function syncDesktopBridgeSession(userId: string | null): Promise<void> {
  lastSyncedUserId = userId;
  if (!isTauriDesktop()) return Promise.resolve();
  return desktopSession.setSession(userId ? `${AUTH_SERVER_HTTP}:${userId}` : null, async () => {
    const token = await resolveDesktopBridgeToken();
    if (!token) throw new Error('本地 Agent 需要登录凭据，请重新登录后重试');
    // Re-select the server's isolated native config even when restored from the local credential store.
    if (!await authSaveToken(AUTH_SERVER_HTTP, token, userId ?? undefined)) throw new Error('同步本地登录凭据失败，请重试');
    const status = await bridgeStart();
    if (!status || status.state === 'error') throw new Error(status?.lastError || '本地 Bridge 启动失败');
  });
}

export async function ensureDesktopBridgeSession(userId?: string | null): Promise<void> {
  if (!isTauriDesktop()) return;
  let resolvedUserId = userId ?? lastSyncedUserId;
  if (!resolvedUserId) {
    try {
      const session = await authClient.getSession();
      resolvedUserId = session.data?.user?.id ?? null;
    } catch {
      // Ignore; handled below
    }
  }
  if (!resolvedUserId) {
    throw new Error('请先登录 BubAI 账号，再创建本地 Agent');
  }
  await syncDesktopBridgeSession(resolvedUserId);
}

export async function setConfiguredServerUrl(nextUrl: string): Promise<void> {
  const normalized = normalizeServerUrl(nextUrl);
  if (!isTauriDesktop() || normalized === AUTH_SERVER_HTTP) return;
  tokenGeneration += 1;
  await syncDesktopBridgeSession(null);
  await credentialWrite;
  // Stop also covers a manually started Bridge before login.
  if (!await bridgeStop()) throw new Error('无法停止本地 Bridge，服务器尚未切换');
  window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
  window.history.replaceState(null, '', '/');
  window.location.reload();
}

export function buildAuthenticatedWsUrl(serverHttp = AUTH_SERVER_HTTP): string {
  const baseWs = serverHttp.replace(/^http/i, 'ws') + '/ws';
  const token = getDesktopBearerToken(serverHttp);
  if (!token) return baseWs;
  const sep = baseWs.includes('?') ? '&' : '?';
  return `${baseWs}${sep}token=${encodeURIComponent(token)}`;
}

function withDesktopAuthHeaders(init?: RequestInit): RequestInit {
  const token = getDesktopBearerToken();
  if (!token) {
    return { ...init, credentials: 'include' };
  }
  const headers = new Headers(init?.headers);
  if (!headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return { ...init, headers, credentials: 'include' };
}

async function captureBearerFromResponse(response: Response, generation: number): Promise<void> {
  if (!isTauriDesktop() || generation !== tokenGeneration) return;
  const nextToken = response.headers.get('set-auth-token');
  if (nextToken && nextToken.trim()) {
    await setDesktopBearerToken(nextToken.trim());
  }
}

export const desktopAuthFetch: typeof fetch = async (input, init) => {
  const generation = tokenGeneration;
  const transport = isTauriDesktop() ? desktopFetch : fetch;
  const response = await transport(input, withDesktopAuthHeaders(init));
  await captureBearerFromResponse(response, generation);
  return response;
};

export const authClient = createAuthClient({
  baseURL: AUTH_SERVER_HTTP,
  fetchOptions: {
    credentials: 'include',
    ...(isTauriDesktop() ? { customFetchImpl: desktopAuthFetch } : {}),
    auth: {
      type: 'Bearer',
      token: () => getDesktopBearerToken() ?? '',
    },
  },
  plugins: [emailOTPClient(), organizationClient(), deviceAuthorizationClient()],
});

export interface InstanceAuthInfo {
  name: string;
  authRequired: boolean;
  emailAndPasswordEnabled: boolean;
}

export function resolveDisplayName(
  name?: string | null,
  email?: string | null,
  fallback = 'User',
): string {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  const trimmedEmail = email?.trim();
  if (trimmedEmail) {
    const localPart = trimmedEmail.split('@')[0]?.trim();
    if (localPart) return localPart;
    return trimmedEmail;
  }
  return fallback;
}

export function notifyUnauthorized(): void {
  window.dispatchEvent(new CustomEvent('bubai:unauthorized'));
}

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const generation = tokenGeneration;
  const transport = isTauriDesktop() ? desktopFetch : fetch;
  const response = await transport(input, withDesktopAuthHeaders(init));
  await captureBearerFromResponse(response, generation);
  if (response.status === 401) {
    notifyUnauthorized();
  }
  return response;
}
