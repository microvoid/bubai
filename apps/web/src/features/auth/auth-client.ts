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
  desktopFetch,
  isTauriDesktop,
} from '../../shared/desktop-bridge';

const SERVER_URL_STORAGE_KEY = 'bubai:server_url';
const BEARER_TOKEN_STORAGE_PREFIX = 'bubai:bearer_token:';
const DEFAULT_DESKTOP_SERVER_URL = 'https://bubai.app';

export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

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
      return normalizeServerUrl(envUrl);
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

let cachedDesktopBearerToken: string | null = null;

function tokenStorageKey(serverUrl: string): string {
  return `${BEARER_TOKEN_STORAGE_PREFIX}${normalizeServerUrl(serverUrl)}`;
}

export function getDesktopBearerToken(serverUrl = AUTH_SERVER_HTTP): string | null {
  if (cachedDesktopBearerToken) return cachedDesktopBearerToken;
  if (typeof window === 'undefined' || !isTauriDesktop()) return null;
  try {
    cachedDesktopBearerToken = window.localStorage.getItem(tokenStorageKey(serverUrl));
  } catch {
    cachedDesktopBearerToken = null;
  }
  return cachedDesktopBearerToken;
}

export function setDesktopBearerToken(token: string | null, serverUrl = AUTH_SERVER_HTTP): void {
  const normalized = token?.trim() || null;
  cachedDesktopBearerToken = normalized;
  if (typeof window === 'undefined' || !isTauriDesktop()) return;
  try {
    const key = tokenStorageKey(serverUrl);
    if (normalized) {
      window.localStorage.setItem(key, normalized);
      void authSaveToken(normalizeServerUrl(serverUrl), normalized);
    } else {
      window.localStorage.removeItem(key);
      void authClearToken(normalizeServerUrl(serverUrl));
    }
  } catch {
    // ignore
  }
}

export async function hydrateDesktopBearerToken(serverUrl = AUTH_SERVER_HTTP): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  const fromKeychain = await authLoadToken(normalizeServerUrl(serverUrl));
  if (fromKeychain) {
    cachedDesktopBearerToken = fromKeychain;
    try {
      window.localStorage.setItem(tokenStorageKey(serverUrl), fromKeychain);
    } catch {
      // ignore
    }
    return fromKeychain;
  }
  return getDesktopBearerToken(serverUrl);
}

export function setConfiguredServerUrl(nextUrl: string): void {
  const normalized = normalizeServerUrl(nextUrl);
  if (!/^https?:\/\//i.test(normalized)) {
    throw new Error('Server URL must start with http:// or https://');
  }
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
    window.location.reload();
  }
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

function captureBearerFromResponse(response: Response): void {
  if (!isTauriDesktop()) return;
  const nextToken = response.headers.get('set-auth-token');
  if (nextToken && nextToken.trim()) {
    setDesktopBearerToken(nextToken.trim());
  }
}

export const desktopAuthFetch: typeof fetch = async (input, init) => {
  const transport = isTauriDesktop() ? desktopFetch : fetch;
  const response = await transport(input, withDesktopAuthHeaders(init));
  captureBearerFromResponse(response);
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
    onResponse: ({ response }) => {
      captureBearerFromResponse(response);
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
  const transport = isTauriDesktop() ? desktopFetch : fetch;
  const response = await transport(input, withDesktopAuthHeaders(init));
  captureBearerFromResponse(response);
  if (response.status === 401) {
    notifyUnauthorized();
  }
  return response;
}
