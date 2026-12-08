import { enqueue, readOutbox, removeFromOutbox, updateEntry, type OutgoingMessage } from './outbox';
import { drainOutbox, type SendResult } from './drainOutbox';
import { uploadStaged, removeStaged } from '../services/pickAttachments';
import { cached, saveSnapshot, settleQueued } from './localTimeline';
import { coalescedRefresh } from './coalescedRefresh';
import {
  BubaiStore,
  EMPTY_ASKS,
  EMPTY_CHANNELS,
  EMPTY_ORGANIZATIONS,
  EMPTY_PARTICIPANTS,
  EMPTY_SESSIONS,
  EMPTY_SIDEBAR_GROUPS,
  applyChannelDeleted,
  applyChannelMembersUpdated,
  applyChannelUpdated,
  applyClearChannelUnread,
  applyMessageCreatedToChannels,
  reconcileAsks,
  reconcileParticipants,
  reconcileSessions,
  shallowEqual,
  type BubaiAuthState,
  type BubaiStateFields,
  type BubaiStateSnapshot,
  type BubaiStatusState,
  type BubaiStoreApi,
  type SidebarGroups,
} from './bubaiStore';
import { checkSessionResponse, onSessionExpired } from '@/services/sessionExpiry';
import {
  createMobileTracedFetch,
  identifyMobileUser,
  resetMobileTelemetry,
  trackMobileEvent,
} from '@/services/telemetry';
import {
  deviceIsRegistered,
  migrateLegacyDevice,
  registerPushDevice,
  syncPushDeviceLocale,
  unregisterDevice,
} from '@/services/pushNotifications';
import {
  getActiveLocale,
  hydrateUserLocale,
  mobileI18n,
  setLocalePreference as persistLocalePreference,
  useLocale,
  type LocalePreference,
  type SupportedLocale,
} from '@/i18n';
import {
  BubaiClient,
  normalizeServerUrl,
  findMentionedNonMemberAgents,
  type BootstrapPayload,
  type BotmuxPendingAsk,
  type BotmuxSession,
  type Channel,
  type InstanceInfo,
  type Participant,
  type ServerWsEvent,
  type WsConnectionState,
} from '@bubai/chat-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Alert, AppState, type AppStateStatus } from 'react-native';
import {
  mobileCreateOrganization,
  mobileGetSession,
  mobileListOrganizations,
  mobileSendEmailOtp,
  mobileSetActiveOrganization,
  mobileSignInWithEmailOtp,
  mobileSignInWithPassword,
  mobileSignOut,
  mobileSignUpWithPassword,
  type MobileAuthOrg,
  type MobileAuthUser,
} from '@/services/auth';

export {
  shallowEqual,
  type BubaiAuthState,
  type BubaiStateFields,
  type BubaiStateSnapshot,
  type BubaiStatusState,
  type BubaiStoreApi,
  type SidebarGroups,
};

const SERVER_URL_KEY = 'bubai.server.url';
const AUTH_TOKEN_KEY = 'bubai.auth.token';
function tokenKey(url: string) {
  const encoded = Array.from(normalizeServerUrl(url), c => c.codePointAt(0)!.toString(16)).join('.');
  return `${AUTH_TOKEN_KEY}.${encoded}`;
}
async function clearSavedSession(url: string) {
  const key = tokenKey(url);
  await Promise.all([key, key + '.identity'].map(item => SecureStore.deleteItemAsync(item)));
}
export const PRODUCTION_SERVER_URL = 'https://bubai.app';
export const DEFAULT_SERVER_URL =
  process.env.EXPO_PUBLIC_SERVER_URL || PRODUCTION_SERVER_URL;

export interface BubaiActionsValue {
  client: BubaiClient | null;
  connectToServer: (rawUrl: string) => Promise<InstanceInfo & { signedIn: boolean }>;
  disconnectServer: () => Promise<void>;
  sendEmailOtp: (email: string) => Promise<void>;
  signInWithOtp: (email: string, otp: string) => Promise<void>;
  signInWithPassword: (email: string, password: string) => Promise<void>;
  signUpWithPassword: (email: string, password: string, name: string) => Promise<boolean>;
  reloadAccount: () => Promise<void>;
  switchOrganization: (orgId: string) => Promise<void>;
  notificationRegistration: () => Promise<boolean>;
  setNotificationsEnabled: (enabled: boolean) => Promise<void>;
  setLocalePreference: (pref: LocalePreference) => Promise<SupportedLocale>;
  signOut: () => Promise<void>;
  refreshBootstrap: () => Promise<void>;
  upsertChannel: (channel: Channel) => void;
  removeChannel: (channelId: string) => void;
  answerAsk: (ask: BotmuxPendingAsk, optionKey: string) => Promise<void>;
  sendTyping: (channelId: string) => void;
  sendWsMessage: (payload: OutgoingMessage) => Promise<SendResult>;
  subscribeWsEvents: (listener: (event: ServerWsEvent) => void) => () => void;
  markThreadRead: (channelId: string, rootId: string) => void;
  clearChannelUnread: (channelId: string) => void;
}

export interface BubaiContextValue extends BubaiStateFields, BubaiActionsValue {}

const BubaiStoreContext = createContext<BubaiStore | null>(null);
const BubaiActionsContext = createContext<BubaiActionsValue | null>(null);

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_MEDIA_CREDENTIALS: { serverUrl: string | null; authToken: string | null } = {
  serverUrl: null,
  authToken: null,
};

const selectBubaiAuth = (state: BubaiStateSnapshot): BubaiAuthState => ({
  hydrated: state.hydrated,
  serverUrl: state.serverUrl,
  authToken: state.authToken,
  authUser: state.authUser,
  authRequired: state.authRequired,
  organizations: state.organizations,
  activeOrgId: state.activeOrgId,
  currentUserId: state.currentUserId,
  instance: state.instance,
  botmuxConnected: state.botmuxConnected,
});

const selectBubaiStatus = (state: BubaiStateSnapshot): BubaiStatusState => ({
  isLoading: state.isLoading,
  error: state.error,
});

const selectMediaCredentials = (
  state: BubaiStateSnapshot,
): { serverUrl: string | null; authToken: string | null } => ({
  serverUrl: state.serverUrl,
  authToken: state.authToken,
});

const selectChannels = (state: BubaiStateSnapshot): Channel[] => state.channels;
const selectChannelMap = (state: BubaiStateSnapshot): ReadonlyMap<string, Channel> =>
  state.channelMap;
const selectParticipants = (state: BubaiStateSnapshot): Participant[] => state.participants;
const selectParticipantMap = (state: BubaiStateSnapshot): ReadonlyMap<string, Participant> =>
  state.participantMap;
const selectSidebarGroups = (state: BubaiStateSnapshot): SidebarGroups => state.sidebarGroups;
const selectAsks = (state: BubaiStateSnapshot): BotmuxPendingAsk[] => state.asks;
const selectSessions = (state: BubaiStateSnapshot): BotmuxSession[] => state.sessions;
const selectWsState = (state: BubaiStateSnapshot): WsConnectionState => state.wsState;
const selectSnapshot = (state: BubaiStateSnapshot): BubaiStateSnapshot => state;

export function BubaiProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const { locale: activeLocale } = useLocale();
  const [hydrated, setHydrated] = useState(false);
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<MobileAuthUser | null>(null);
  const [organizations, setOrganizations] = useState<MobileAuthOrg[]>(EMPTY_ORGANIZATIONS);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [instance, setInstance] = useState<InstanceInfo | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('closed');
  const wsHandleRef = useRef<ReturnType<BubaiClient['connectWebSocket']> | null>(null);
  const wsListenersRef = useRef(new Set<(event: ServerWsEvent) => void>());

  const authRevision = useRef(0);
  const selectedUrl = useRef<string | null>(null);
  const activeCredentials = useRef({ serverUrl, authToken });
  activeCredentials.current = { serverUrl, authToken };
  const [sessionError, setSessionError] = useState<string | null>(null);
  const retrySession = useRef(false);
  retrySession.current = Boolean(sessionError);

  const hydrateSessionAndOrgs = useCallback(async (url: string, token: string) => {
    if (selectedUrl.current !== url) return null;
    const revision = ++authRevision.current;
    setSessionError(null);
    const session = await mobileGetSession(url, token);
    if (revision !== authRevision.current) return null;
    if (!session) {
      setAuthToken(null);
      setAuthUser(null);
      setOrganizations(EMPTY_ORGANIZATIONS);
      setActiveOrgId(null);
      await clearSavedSession(url);
      return null;
    }
    setAuthToken(token);
    setAuthUser(session.user);
    let orgs = await mobileListOrganizations(url, token);
    if (revision !== authRevision.current) return null;
    let resolvedOrgId = session.activeOrganizationId;
    if (orgs.length === 0) {
      const created = await mobileCreateOrganization(url, token, `${session.user.name}'s Community`).catch(
        () => null,
      );
      if (created) orgs = [created];
    }
    if (!resolvedOrgId && orgs[0]?.id) {
      await mobileSetActiveOrganization(url, token, orgs[0].id).catch(() => {});
      resolvedOrgId = orgs[0].id;
    }
    if (revision !== authRevision.current) return null;
    setOrganizations(orgs.length > 0 ? orgs : EMPTY_ORGANIZATIONS);
    void SecureStore.setItemAsync(
      tokenKey(url) + '.identity',
      JSON.stringify({ token, user: session.user, orgs, orgId: resolvedOrgId }),
    ).catch(() => {});
    setActiveOrgId(resolvedOrgId);
    return session;
  }, []);

  useEffect(() => {
    void SecureStore.getItemAsync(SERVER_URL_KEY).catch(() => null).then(async (savedUrl) => {
      let resolvedUrl = DEFAULT_SERVER_URL;
      if (savedUrl) {
        try {
          resolvedUrl = normalizeServerUrl(savedUrl);
        } catch {
          resolvedUrl = DEFAULT_SERVER_URL;
        }
      }
      const savedToken = await SecureStore.getItemAsync(tokenKey(resolvedUrl));
      const localInstance = cached<InstanceInfo>(JSON.stringify(['instance', resolvedUrl]));
      // Always default to DEFAULT_SERVER_URL (https://bubai.app) on launch so first-time users
      // go straight to login without entering a server link or scanning a QR code.
      selectedUrl.current = resolvedUrl;
      setServerUrl(resolvedUrl);
      if (localInstance) setInstance(localInstance);
      if (savedToken) {
        const identity = await SecureStore.getItemAsync(tokenKey(resolvedUrl) + '.identity').catch(() => null);
        if (identity) {
          try {
            const prior = JSON.parse(identity);
            if (prior.token === savedToken) {
              if (prior.user?.id) migrateLegacyDevice(tokenKey(resolvedUrl) + '.push', prior.user.id);
              setAuthUser(prior.user);
              setOrganizations(Array.isArray(prior.orgs) && prior.orgs.length > 0 ? prior.orgs : EMPTY_ORGANIZATIONS);
              setActiveOrgId(prior.orgId);
              if (localInstance) setHydrated(true);
            }
          } catch {
            // ignore malformed cached identity
          }
        }
        setAuthToken(savedToken);
        await hydrateSessionAndOrgs(resolvedUrl, savedToken).catch(error => setSessionError(String(error)));
      }
    }).catch(error => setSessionError(String(error))).finally(() => setHydrated(true));
  }, [hydrateSessionAndOrgs]);

  const currentUserId = authUser?.id || (instance?.authRequired ? '' : 'u-owner');
  const authRequired = Boolean(instance?.authRequired);
  const canQueryWorkspace = hydrated && Boolean(instance) && Boolean(serverUrl) && (!authRequired || Boolean(authToken));

  useEffect(() => onSessionExpired((expiredServerUrl, expiredAuthToken) => {
    const active = activeCredentials.current;
    if (selectedUrl.current === expiredServerUrl &&
        active.serverUrl === expiredServerUrl && active.authToken === expiredAuthToken) {
      activeCredentials.current = { serverUrl: expiredServerUrl, authToken: null };
      ++authRevision.current;
      setAuthToken(null);
      setAuthUser(null);
      setOrganizations(EMPTY_ORGANIZATIONS);
      setActiveOrgId(null);
      queryClient.clear();
      void clearSavedSession(expiredServerUrl);
      Alert.alert(
        mobileI18n.t('auth:sessionExpired.title'),
        mobileI18n.t('auth:sessionExpired.description'),
      );
    }
  }), [queryClient]);

  const client = useMemo(() => {
    if (!serverUrl) return null;
    const tracedFetch = createMobileTracedFetch(serverUrl, fetch);
    const nextClient = new BubaiClient({
      baseUrl: serverUrl,
      token: authToken || undefined,
      locale: getActiveLocale(),
      fetchImpl: async (url, init) => {
        const res = await tracedFetch(url, init);
        checkSessionResponse(res.status, serverUrl, authToken);
        return res;
      },
    });
    nextClient.setLocale(getActiveLocale());
    return nextClient;
  }, [authToken, serverUrl]);

  const appOpenedTrackedRef = useRef(false);
  const appStartAtRef = useRef(Date.now());
  useEffect(() => {
    if (!hydrated || appOpenedTrackedRef.current) return;
    appOpenedTrackedRef.current = true;
    trackMobileEvent('app_opened', {
      cold_start_ms: Math.max(0, Date.now() - appStartAtRef.current),
      is_authenticated: Boolean(authToken && authUser?.id),
    });
  }, [hydrated, authToken, authUser?.id]);

  const lastIdentifiedRef = useRef<{ userId: string; orgId: string | null } | null>(null);
  useEffect(() => {
    const userId = authUser?.id?.trim() || '';
    if (userId) {
      const prev = lastIdentifiedRef.current;
      if (!prev || prev.userId !== userId || prev.orgId !== activeOrgId) {
        identifyMobileUser(userId, activeOrgId);
        lastIdentifiedRef.current = { userId, orgId: activeOrgId };
      }
    } else if (lastIdentifiedRef.current) {
      resetMobileTelemetry();
      lastIdentifiedRef.current = null;
    }
  }, [authUser?.id, activeOrgId]);

  useEffect(() => {
    client?.setLocale(activeLocale);
  }, [activeLocale, client]);

  const discovery = useQuery({
    queryKey: ['instance', serverUrl],
    enabled: hydrated && Boolean(client),
    queryFn: async () => {
      const info = await client!.getInstance();
      saveSnapshot(JSON.stringify(['instance', serverUrl]), info);
      return info;
    },
  });
  useEffect(() => {
    if (discovery.data) setInstance(discovery.data);
  }, [discovery.data]);

  const bootstrapQueryKey = useMemo(
    () => ['bootstrap', serverUrl, currentUserId, activeOrgId, Boolean(authToken)] as const,
    [activeOrgId, authToken, currentUserId, serverUrl],
  );
  const bootstrapKeyId = useMemo(() => JSON.stringify(bootstrapQueryKey), [bootstrapQueryKey]);
  const [localChannels, setLocalChannels] = useState<{
    key: string;
    items: Array<{ channel: Channel; addedAt: number }>;
  }>({
    key: '',
    items: [],
  });

  const bootstrapQuery = useQuery<BootstrapPayload>({
    queryKey: bootstrapQueryKey,
    enabled: canQueryWorkspace && Boolean(client) && Boolean(currentUserId),
    initialData: () => currentUserId ? cached<BootstrapPayload>(JSON.stringify(bootstrapQueryKey)) : undefined,
    initialDataUpdatedAt: 0,
    queryFn: async () => {
      if (!client) throw new Error('Not connected');
      const startedAt = Date.now();
      const data = await client.bootstrap(currentUserId);
      const serverLocale =
        (data as BootstrapPayload & { user?: { locale?: string | null } }).user?.locale ??
        data.auth?.locale;
      void hydrateUserLocale(serverLocale).then((resolved) => {
        client.setLocale(resolved);
      });
      saveSnapshot(bootstrapKeyId, { ...data, sessions: [], asks: [] });
      setLocalChannels((prev) => {
        if (prev.key !== bootstrapKeyId || !prev.items.length) return prev;
        const remaining = prev.items.filter((entry) => entry.addedAt > startedAt);
        return remaining.length === prev.items.length ? prev : { key: bootstrapKeyId, items: remaining };
      });
      return data;
    },
    retry: 1,
    staleTime: 10_000,
  });

  const refreshWorkspaceSoon = useRef<() => void>(() => {});
  const refreshActivitySoon = useRef<() => void>(() => {});
  useEffect(() => {
    let workspaceTimer: ReturnType<typeof setTimeout> | undefined;
    let activityTimer: ReturnType<typeof setTimeout> | undefined;
    refreshWorkspaceSoon.current = () => {
      if (workspaceTimer) return;
      workspaceTimer = setTimeout(() => {
        workspaceTimer = undefined;
        void queryClient.invalidateQueries({ queryKey: bootstrapQueryKey });
        void queryClient.invalidateQueries({ queryKey: ['activity', serverUrl, activeOrgId, currentUserId] });
      }, 350);
    };
    refreshActivitySoon.current = () => {
      if (activityTimer) return;
      activityTimer = setTimeout(() => {
        activityTimer = undefined;
        void queryClient.invalidateQueries({ queryKey: ['activity', serverUrl, activeOrgId, currentUserId] });
      }, 350);
    };
    return () => {
      clearTimeout(workspaceTimer);
      clearTimeout(activityTimer);
      refreshWorkspaceSoon.current = () => {};
      refreshActivitySoon.current = () => {};
    };
  }, [queryClient, bootstrapQueryKey, serverUrl, activeOrgId, currentUserId]);

  const outboxKey = JSON.stringify(['outbox', serverUrl, currentUserId, activeOrgId]);
  const activeOutbox = useRef<{ key: string; worker: ReturnType<typeof drainOutbox> } | null>(null);

  // Latest volatile fields for stable action callbacks
  const latestRef = useRef({
    serverUrl,
    authToken,
    authUser,
    currentUserId,
    activeOrgId,
    client,
    bootstrapQueryKey,
    bootstrapKeyId,
    outboxKey,
  });
  latestRef.current = {
    serverUrl,
    authToken,
    authUser,
    currentUserId,
    activeOrgId,
    client,
    bootstrapQueryKey,
    bootstrapKeyId,
    outboxKey,
  };

  // WebSocket live subscription + AppState foreground resume
  useEffect(() => {
    if (!client || !canQueryWorkspace) return;

    const handleEvent = (event: ServerWsEvent) => {
      if (event.type === 'message.created' && event.payload.senderRole === 'human' && event.payload.senderId === currentUserId) {
        const message = event.payload;
        const item = readOutbox(outboxKey).find(entry => entry.messageId === message.id && entry.channelId === message.channelId);
        if (item) {
          const key = JSON.stringify(['timeline', serverUrl, currentUserId, activeOrgId, item.channelId, item.threadId ?? null]);
          settleQueued(key, item.messageId, { ...message, stagedAttachments: undefined, delivery: undefined });
          removeFromOutbox(outboxKey, item.messageId);
          activeOutbox.current?.worker.received(item.messageId);
          void removeStaged(item.stagedAttachments).catch(() => {});
        }
      } else if (event.type === 'message.send_failed') {
        const item = readOutbox(outboxKey).find(entry => entry.messageId === event.payload.messageId);
        if (item) {
          updateEntry(outboxKey, item.messageId, { delivery: 'failed' });
          const key = JSON.stringify(['timeline', serverUrl, currentUserId, activeOrgId, item.channelId, item.threadId ?? null]);
          settleQueued(key, item.messageId, { delivery: 'failed' });
        }
      }

      let needsBootstrapRefresh = false;
      queryClient.setQueryData<BootstrapPayload>(bootstrapQueryKey, (prev) => {
        if (!prev) {
          if (
            event.type === 'message.created' ||
            event.type === 'channel.created' ||
            event.type === 'channel.members.updated'
          ) {
            needsBootstrapRefresh = true;
          }
          return prev;
        }
        switch (event.type) {
          case 'presence.updated': {
            if (!Array.isArray(event.payload?.participants)) return prev;
            const nextParticipants = reconcileParticipants(
              prev.participants,
              event.payload.participants,
            );
            return nextParticipants === prev.participants
              ? prev
              : { ...prev, participants: nextParticipants };
          }
          case 'sessions.updated': {
            const raw = event.payload as { sessions?: BotmuxSession[] } | BotmuxSession[] | null;
            const incoming = Array.isArray(raw)
              ? raw
              : Array.isArray(raw?.sessions)
                ? raw.sessions
                : null;
            if (!incoming) return prev;
            const nextSessions = reconcileSessions(prev.sessions, incoming);
            return nextSessions === prev.sessions
              ? prev
              : { ...prev, sessions: nextSessions };
          }
          case 'asks.updated': {
            const raw = event.payload as { asks?: BotmuxPendingAsk[] } | BotmuxPendingAsk[] | null;
            const incoming = Array.isArray(raw)
              ? raw
              : Array.isArray(raw?.asks)
                ? raw.asks
                : null;
            if (!incoming) return prev;
            const nextAsks = reconcileAsks(prev.asks, incoming);
            return nextAsks === prev.asks ? prev : { ...prev, asks: nextAsks };
          }
          case 'message.created': {
            const result = applyMessageCreatedToChannels(
              prev.channels,
              event.payload,
              currentUserId,
            );
            if (!result.found) {
              needsBootstrapRefresh = true;
              return prev;
            }
            return result.channels === prev.channels
              ? prev
              : { ...prev, channels: result.channels };
          }
          case 'channel.created': {
            if (prev.channels.some((c) => c.id === event.payload.id)) return prev;
            return { ...prev, channels: [...prev.channels, event.payload] };
          }
          case 'channel.members.updated': {
            const ids = new Set<string>();
            for (const m of event.payload.members || []) {
              if (m.userId) ids.add(m.userId);
              if (m.agentId) ids.add(m.agentId);
            }
            if (event.payload.ownerId) ids.add(event.payload.ownerId);
            const result = applyChannelMembersUpdated(
              prev.channels,
              event.payload.channelId,
              Array.from(ids),
            );
            if (!result.found) {
              needsBootstrapRefresh = true;
              return prev;
            }
            return result.channels === prev.channels
              ? prev
              : { ...prev, channels: result.channels };
          }
          case 'channel.updated': {
            const nextChannels = applyChannelUpdated(
              prev.channels,
              event.payload,
              currentUserId,
            );
            return nextChannels === prev.channels
              ? prev
              : { ...prev, channels: nextChannels };
          }
          case 'channel.deleted': {
            const nextChannels = applyChannelDeleted(prev.channels, event.payload.id);
            return nextChannels === prev.channels
              ? prev
              : { ...prev, channels: nextChannels };
          }
          default:
            return prev;
        }
      });

      if (needsBootstrapRefresh) {
        refreshWorkspaceSoon.current();
      } else if (event.type === 'message.created') {
        refreshActivitySoon.current();
      }

      for (const listener of wsListenersRef.current) {
        try {
          listener(event);
        } catch {
          // ignore listener errors
        }
      }
    };

    const handle = client.connectWebSocket({
      userId: currentUserId,
      onEvent: handleEvent,
      onStateChange: state => {
        setWsState(state);
        if (state === 'open') {
          void queryClient.invalidateQueries({ queryKey: bootstrapQueryKey });
          if (authToken && retrySession.current) {
            void hydrateSessionAndOrgs(client.baseUrl, authToken).catch(error => setSessionError(String(error)));
          }
        }
      },
    });
    wsHandleRef.current = handle;

    let lastAppState: AppStateStatus = AppState.currentState;
    const sub = AppState.addEventListener('change', (nextState) => {
      if (lastAppState !== 'active' && nextState === 'active') {
        handle.reconnectNow();
        void queryClient.invalidateQueries({ queryKey: bootstrapQueryKey });
      }
      lastAppState = nextState;
    });

    let wasConnected: boolean | null = null;
    const netSub = Network.addNetworkStateListener((state) => {
      const nowConnected = Boolean(state.isConnected && state.isInternetReachable !== false);
      if (wasConnected === false && nowConnected) {
        handle.reconnectNow();
        void queryClient.invalidateQueries({ queryKey: bootstrapQueryKey });
      }
      wasConnected = nowConnected;
    });

    return () => {
      sub.remove();
      netSub.remove();
      handle.close();
      wsHandleRef.current = null;
    };
  }, [bootstrapQueryKey, canQueryWorkspace, client, currentUserId, queryClient, authToken, authUser, hydrateSessionAndOrgs, serverUrl, activeOrgId, outboxKey]);

  const connectToServer = useCallback(async (rawUrl: string): Promise<InstanceInfo & { signedIn: boolean }> => {
    const normalized = normalizeServerUrl(rawUrl);
    const revision = ++authRevision.current;
    const probeClient = new BubaiClient({ baseUrl: normalized });
    const info = await probeClient.getInstance();
    const token = await SecureStore.getItemAsync(tokenKey(normalized));
    if (authRevision.current !== revision) throw new Error(mobileI18n.t('auth:errors.serverChanged', 'Server selection changed'));
    selectedUrl.current = normalized;
    void SecureStore.setItemAsync(SERVER_URL_KEY, normalized).catch(() => {});
    setAuthToken(token);
    setAuthUser(null);
    setOrganizations(EMPTY_ORGANIZATIONS);
    setActiveOrgId(null);
    setSessionError(null);
    setInstance(info);
    saveSnapshot(JSON.stringify(['instance', normalized]), info);
    setServerUrl(normalized);
    const session = token ? await hydrateSessionAndOrgs(normalized, token) : null;
    return { ...info, signedIn: Boolean(session) };
  }, [hydrateSessionAndOrgs]);

  const disconnectServer = useCallback(async () => {
    const currentServerUrl = latestRef.current.serverUrl;
    ++authRevision.current;
    await Promise.all([
      SecureStore.deleteItemAsync(SERVER_URL_KEY).catch(() => {}),
      currentServerUrl && clearSavedSession(currentServerUrl),
    ]);
    selectedUrl.current = null;
    setServerUrl(null);
    setAuthToken(null);
    setAuthUser(null);
    setOrganizations(EMPTY_ORGANIZATIONS);
    setActiveOrgId(null);
    setInstance(null);
  }, []);

  const sendEmailOtp = useCallback(async (email: string) => {
    const currentServerUrl = latestRef.current.serverUrl;
    if (!currentServerUrl) throw new Error('Not connected to server');
    await mobileSendEmailOtp(currentServerUrl, email);
  }, []);

  const completeMobileLogin = useCallback(
    async (token: string) => {
      const currentServerUrl = latestRef.current.serverUrl;
      if (!currentServerUrl || currentServerUrl !== selectedUrl.current) {
        throw new Error(mobileI18n.t('auth:errors.serverChanged', 'Server selection changed'));
      }
      await Promise.all([
        SecureStore.setItemAsync(SERVER_URL_KEY, currentServerUrl).catch(() => {}),
        SecureStore.setItemAsync(tokenKey(currentServerUrl), token).catch(() => {}),
      ]);
      await hydrateSessionAndOrgs(currentServerUrl, token);
      await queryClient.invalidateQueries({ queryKey: ['bootstrap'] });
    },
    [hydrateSessionAndOrgs, queryClient],
  );

  const signInWithOtp = useCallback(
    async (email: string, otp: string) => {
      const currentServerUrl = latestRef.current.serverUrl;
      if (!currentServerUrl) throw new Error('Not connected to server');
      const session = await mobileSignInWithEmailOtp(currentServerUrl, email, otp);
      await completeMobileLogin(session.token);
    },
    [completeMobileLogin],
  );

  const signInWithPassword = useCallback(
    async (email: string, password: string) => {
      const currentServerUrl = latestRef.current.serverUrl;
      if (!currentServerUrl) throw new Error('Not connected to server');
      const session = await mobileSignInWithPassword(currentServerUrl, email, password);
      await completeMobileLogin(session.token);
    },
    [completeMobileLogin],
  );

  const signUpWithPassword = useCallback(
    async (email: string, password: string, name: string) => {
      const currentServerUrl = latestRef.current.serverUrl;
      if (!currentServerUrl) throw new Error('Not connected to server');
      const session = await mobileSignUpWithPassword(currentServerUrl, email, password, name);
      if (!session) return false;
      await completeMobileLogin(session.token);
      return true;
    },
    [completeMobileLogin],
  );

  const reloadAccount = useCallback(async () => {
    const { serverUrl: currentServerUrl, authToken: currentAuthToken } = latestRef.current;
    if (currentServerUrl && currentAuthToken) {
      await hydrateSessionAndOrgs(currentServerUrl, currentAuthToken);
    }
    await queryClient.invalidateQueries({ queryKey: ['bootstrap'] });
  }, [queryClient, hydrateSessionAndOrgs]);

  const pendingOrgChange = useRef(Promise.resolve());
  const switchOrganization = useCallback(
    (orgId: string) => {
      const {
        serverUrl: capturedServerUrl,
        authToken: capturedAuthToken,
        currentUserId: capturedUserId,
      } = latestRef.current;
      const switchWorkspace = async () => {
        const sessionIsCurrent = () =>
          selectedUrl.current === capturedServerUrl &&
          activeCredentials.current.authToken === capturedAuthToken;
        if (!capturedServerUrl || !capturedAuthToken || !sessionIsCurrent()) {
          throw new Error(mobileI18n.t('server:errors.AUTH_SIGN_IN_REQUIRED'));
        }

        await mobileSetActiveOrganization(capturedServerUrl, capturedAuthToken, orgId);
        if (!sessionIsCurrent()) throw new Error(mobileI18n.t('auth:errors.sessionChanged', 'Sign-in state changed'));
        // An older cold-start session lookup must not restore the previous workspace.
        ++authRevision.current;
        const identityKey = tokenKey(capturedServerUrl) + '.identity';
        const identity = await SecureStore.getItemAsync(identityKey).catch(() => null);
        if (identity) {
          try {
            const parsed = JSON.parse(identity);
            await SecureStore.setItemAsync(
              identityKey,
              JSON.stringify({ ...parsed, orgId }),
            ).catch(() => {});
          } catch {
            // ignore malformed cached identity
          }
        }
        setActiveOrgId(orgId);
        await queryClient.invalidateQueries({
          queryKey: ['bootstrap', capturedServerUrl, capturedUserId, orgId],
        });
      };
      // A menu selection and notification tap can race on the same server-side session.
      const change = pendingOrgChange.current.then(switchWorkspace);
      pendingOrgChange.current = change.catch(() => {});
      return change;
    },
    [queryClient],
  );

  const notificationRegistration = useCallback(async () => {
    const { serverUrl: currentServerUrl, authUser: currentAuthUser } = latestRef.current;
    return Boolean(
      currentServerUrl &&
        currentAuthUser &&
        (await deviceIsRegistered(tokenKey(currentServerUrl) + '.push', currentAuthUser.id)),
    );
  }, []);

  const setNotificationsEnabled = useCallback(async (enabled: boolean) => {
    const {
      client: currentClient,
      serverUrl: currentServerUrl,
      authUser: currentAuthUser,
    } = latestRef.current;
    if (!currentClient || !currentServerUrl || !currentAuthUser) {
      throw new Error(mobileI18n.t('server:errors.AUTH_SIGN_IN_REQUIRED'));
    }
    const key = tokenKey(currentServerUrl) + '.push';
    if (enabled) await registerPushDevice(currentClient, key, currentAuthUser.id, getActiveLocale());
    else await unregisterDevice(currentClient, key, currentAuthUser.id);
  }, []);

  const setLocalePreference = useCallback(async (pref: LocalePreference): Promise<SupportedLocale> => {
    const nextLocale = await persistLocalePreference(pref);
    const {
      client: currentClient,
      serverUrl: currentServerUrl,
      authToken: currentAuthToken,
      authUser: currentAuthUser,
    } = latestRef.current;
    if (currentClient) {
      currentClient.setLocale(nextLocale);
      if (currentAuthToken) {
        await currentClient
          .updateProfilePreferences({ locale: pref === 'system' ? null : pref })
          .catch(() => {});
      }
      if (currentServerUrl && currentAuthUser) {
        const key = tokenKey(currentServerUrl) + '.push';
        await syncPushDeviceLocale(currentClient, key, currentAuthUser.id, nextLocale).catch(() => {});
      }
    }
    return nextLocale;
  }, []);

  const signOut = useCallback(async () => {
    const {
      client: currentClient,
      serverUrl: currentServerUrl,
      authToken: currentAuthToken,
      authUser: currentAuthUser,
    } = latestRef.current;
    if (currentClient && currentServerUrl && currentAuthToken) {
      if (currentAuthUser) {
        await unregisterDevice(currentClient, tokenKey(currentServerUrl) + '.push', currentAuthUser.id);
      }
      await mobileSignOut(currentServerUrl, currentAuthToken);
    }
    ++authRevision.current;
    if (currentServerUrl) await clearSavedSession(currentServerUrl);
    setAuthToken(null);
    setAuthUser(null);
    setOrganizations(EMPTY_ORGANIZATIONS);
    setActiveOrgId(null);
    queryClient.clear();
  }, [queryClient]);

  const refreshBootstrap = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: latestRef.current.bootstrapQueryKey });
  }, [queryClient]);

  const upsertChannel = useCallback(
    (channel: Channel) => {
      const { bootstrapKeyId: currentBootstrapKeyId, bootstrapQueryKey: currentBootstrapQueryKey } =
        latestRef.current;
      const addedAt = Date.now();
      setLocalChannels((prev) => {
        const base = prev.key === currentBootstrapKeyId ? prev.items : [];
        const exists = base.some((entry) => entry.channel.id === channel.id);
        const items = exists
          ? base.map((entry) =>
              entry.channel.id === channel.id
                ? { channel: { ...entry.channel, ...channel }, addedAt }
                : entry,
            )
          : [...base, { channel, addedAt }];
        return { key: currentBootstrapKeyId, items };
      });
      queryClient.setQueryData<BootstrapPayload>(currentBootstrapQueryKey, (old) => {
        if (!old) return old;
        const idx = old.channels.findIndex((c) => c.id === channel.id);
        let nextChannels: Channel[];
        if (idx !== -1) {
          nextChannels = old.channels.slice();
          nextChannels[idx] = { ...old.channels[idx], ...channel };
        } else {
          nextChannels = [...old.channels, channel];
        }
        const next = { ...old, channels: nextChannels };
        saveSnapshot(currentBootstrapKeyId, { ...next, sessions: [], asks: [] });
        return next;
      });
    },
    [queryClient],
  );

  const removeChannel = useCallback(
    (channelId: string) => {
      const { bootstrapKeyId: currentBootstrapKeyId, bootstrapQueryKey: currentBootstrapQueryKey } =
        latestRef.current;
      setLocalChannels((prev) => {
        if (prev.key !== currentBootstrapKeyId || !prev.items.length) return prev;
        const items = prev.items.filter((entry) => entry.channel.id !== channelId);
        return items.length === prev.items.length ? prev : { key: currentBootstrapKeyId, items };
      });
      queryClient.setQueryData<BootstrapPayload>(currentBootstrapQueryKey, (old) => {
        if (!old) return old;
        const channels = applyChannelDeleted(old.channels, channelId);
        if (channels === old.channels) return old;
        const next = { ...old, channels };
        saveSnapshot(currentBootstrapKeyId, { ...next, sessions: [], asks: [] });
        return next;
      });
    },
    [queryClient],
  );

  const answerAsk = useCallback(
    async (ask: BotmuxPendingAsk, optionKey: string) => {
      const { client: currentClient, currentUserId: userId } = latestRef.current;
      if (!currentClient) return;
      await currentClient.answerAsk({
        askId: ask.askId,
        larkAppId: ask.larkAppId,
        selections: [[optionKey]],
        by: userId,
      });
      await refreshBootstrap();
    },
    [refreshBootstrap],
  );

  const sendTyping = useCallback((channelId: string) => {
    wsHandleRef.current?.send({
      type: 'typing.start',
      payload: { channelId, userId: latestRef.current.currentUserId },
    });
  }, []);

  useEffect(() => {
    const socket = wsHandleRef.current;
    if (!socket || wsState !== 'open' || !canQueryWorkspace || !client) return;
    const worker = drainOutbox({
      entries: () => readOutbox(outboxKey),
      checkpoint: (id, patch) => updateEntry(outboxKey, id, patch),
      upload: (file, channelId) => uploadStaged(client, file, channelId),
      transmit: payload => socket.sendMessage({ ...payload, senderId: currentUserId }),
      settle: (item, delivery) => {
        const key = JSON.stringify(['timeline', serverUrl, currentUserId, activeOrgId, item.channelId, item.threadId ?? null]);
        settleQueued(key, item.messageId, { delivery });
      },
    });
    activeOutbox.current = { key: outboxKey, worker };
    return () => {
      worker.close();
      activeOutbox.current = null;
    };
  }, [outboxKey, currentUserId, wsState, canQueryWorkspace, serverUrl, activeOrgId, client, authUser, hydrateSessionAndOrgs]);

  const sendWsMessage = useCallback<BubaiActionsValue['sendWsMessage']>(async payload => {
    const {
      client: currentClient,
      bootstrapQueryKey: currentBootstrapQueryKey,
      outboxKey: currentOutboxKey,
    } = latestRef.current;
    const workspace = queryClient.getQueryData<BootstrapPayload>(currentBootstrapQueryKey);
    const channel = workspace?.channels.find(ch => ch.id === payload.channelId);
    if (channel?.kind !== 'dm' && channel?.memberIds && workspace && currentClient) {
      const outsiders = findMentionedNonMemberAgents(payload.content, workspace.participants, new Set(channel.memberIds));
      if (outsiders.length) {
        const separator = mobileI18n.t('agents:schedule.weekdays.separator');
        const invite = await new Promise<'invite' | 'send' | 'cancel'>(resolve =>
          Alert.alert(
            mobileI18n.t('chat:composer.outsideAgentTitle', 'Mentioned agent outside channel'),
            outsiders.map(agent => agent.name).join(separator),
            [
              { text: mobileI18n.t('common:actions.cancel'), style: 'cancel', onPress: () => resolve('cancel') },
              { text: mobileI18n.t('chat:composer.sendOnly', 'Send only'), onPress: () => resolve('send') },
              { text: mobileI18n.t('chat:composer.inviteAndSend', 'Invite & send'), onPress: () => resolve('invite') },
            ],
            { cancelable: true, onDismiss: () => resolve('cancel') },
          ));
        if (invite === 'cancel') throw new Error(mobileI18n.t('chat:composer.sendCancelled', 'Send cancelled'));
        if (invite === 'invite') {
          await Promise.all(outsiders.map(agent => currentClient.upsertChannelMember(channel.id, { agentId: agent.id })));
        }
      }
    }
    enqueue(currentOutboxKey, payload);
    const active = activeOutbox.current;
    return active?.key === currentOutboxKey ? active.worker.attempt(payload.messageId) : 'queued';
  }, [queryClient]);

  const subscribeWsEvents = useCallback((listener: (event: ServerWsEvent) => void) => {
    wsListenersRef.current.add(listener);
    return () => {
      wsListenersRef.current.delete(listener);
    };
  }, []);

  const scheduleRead = useRef<(channelId: string, rootId?: string) => void>(() => {});
  useEffect(() => {
    if (!client) return;
    const reads = coalescedRefresh(async (key: string) => {
      const [channelId, rootId] = JSON.parse(key) as [string, string | null];
      return rootId
        ? client.markThreadRead(channelId, rootId, currentUserId)
        : client.markChannelRead(channelId, currentUserId);
    }, () => refreshWorkspaceSoon.current());
    scheduleRead.current = (channelId, rootId) => reads.schedule(JSON.stringify([channelId, rootId]));
    return () => {
      reads.close();
      scheduleRead.current = () => {};
    };
  }, [client, currentUserId, activeOrgId]);

  const markThreadRead = useCallback((channelId: string, rootId: string) => {
    scheduleRead.current(channelId, rootId);
  }, []);

  const clearChannelUnread = useCallback(
    (channelId: string) => {
      queryClient.setQueryData<BootstrapPayload>(latestRef.current.bootstrapQueryKey, (prev) => {
        if (!prev) return prev;
        const nextChannels = applyClearChannelUnread(prev.channels, channelId);
        return nextChannels === prev.channels ? prev : { ...prev, channels: nextChannels };
      });
      scheduleRead.current(channelId);
    },
    [queryClient],
  );

  const data = bootstrapQuery.data;
  const channels = useMemo(() => {
    const remote = data?.channels ?? EMPTY_CHANNELS;
    if (localChannels.key !== bootstrapKeyId || !localChannels.items.length) return remote;
    const remoteIds = new Set(remote.map((c) => c.id));
    const extras = localChannels.items
      .map((entry) => entry.channel)
      .filter((c) => !remoteIds.has(c.id));
    return extras.length ? [...remote, ...extras] : remote;
  }, [bootstrapKeyId, data?.channels, localChannels]);

  const stateFields: BubaiStateFields = {
    hydrated: hydrated && !(serverUrl && !discovery.isError && !instance),
    serverUrl,
    authToken,
    authUser,
    authRequired,
    organizations,
    activeOrgId,
    currentUserId,
    wsState,
    instance,
    sidebarGroups: data?.sidebarGroups ?? EMPTY_SIDEBAR_GROUPS,
    channels,
    participants: data?.participants ?? EMPTY_PARTICIPANTS,
    sessions: data?.sessions ?? EMPTY_SESSIONS,
    asks: data?.asks ?? EMPTY_ASKS,
    botmuxConnected: Boolean(data?.botmuxStatus?.authenticated ?? instance?.botmux?.authenticated),
    isLoading: bootstrapQuery.isLoading,
    error:
      sessionError ??
      discovery.error?.message ??
      (bootstrapQuery.error instanceof Error ? bootstrapQuery.error.message : null),
  };

  const storeRef = useRef<BubaiStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new BubaiStore(stateFields);
  }
  const store = storeRef.current;

  useLayoutEffect(() => {
    store.setState(stateFields);
  });

  const actionsValue = useMemo<BubaiActionsValue>(
    () => ({
      client,
      connectToServer,
      disconnectServer,
      sendEmailOtp,
      signInWithOtp,
      signInWithPassword,
      signUpWithPassword,
      reloadAccount,
      switchOrganization,
      notificationRegistration,
      setNotificationsEnabled,
      setLocalePreference,
      signOut,
      refreshBootstrap,
      upsertChannel,
      removeChannel,
      answerAsk,
      sendTyping,
      sendWsMessage,
      subscribeWsEvents,
      markThreadRead,
      clearChannelUnread,
    }),
    [
      client,
      connectToServer,
      disconnectServer,
      sendEmailOtp,
      signInWithOtp,
      signInWithPassword,
      signUpWithPassword,
      reloadAccount,
      switchOrganization,
      notificationRegistration,
      setNotificationsEnabled,
      setLocalePreference,
      signOut,
      refreshBootstrap,
      upsertChannel,
      removeChannel,
      answerAsk,
      sendTyping,
      sendWsMessage,
      subscribeWsEvents,
      markThreadRead,
      clearChannelUnread,
    ],
  );

  return (
    <BubaiStoreContext.Provider value={store}>
      <BubaiActionsContext.Provider value={actionsValue}>
        {children}
      </BubaiActionsContext.Provider>
    </BubaiStoreContext.Provider>
  );
}

function useBubaiStoreInternal(): BubaiStore {
  const store = useContext(BubaiStoreContext);
  if (!store) throw new Error('useBubai hooks must be used inside BubaiProvider');
  return store;
}

export function useBubaiStoreApi(): BubaiStoreApi {
  return useBubaiStoreInternal().api;
}

export function useBubaiActions(): BubaiActionsValue {
  const ctx = useContext(BubaiActionsContext);
  if (!ctx) throw new Error('useBubaiActions must be used inside BubaiProvider');
  return ctx;
}

export function useBubaiSelector<T>(
  selector: (state: BubaiStateSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const store = useBubaiStoreInternal();
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const cacheRef = useRef<{
    hasValue: boolean;
    snapshot: BubaiStateSnapshot | null;
    selector: ((state: BubaiStateSnapshot) => T) | null;
    value: T;
  }>({
    hasValue: false,
    snapshot: null,
    selector: null,
    value: undefined as T,
  });

  const getSelection = useCallback((): T => {
    const nextSnapshot = store.getSnapshot();
    const currentSelector = selectorRef.current;
    const cache = cacheRef.current;

    if (
      cache.hasValue &&
      cache.snapshot === nextSnapshot &&
      cache.selector === currentSelector
    ) {
      return cache.value;
    }

    const nextValue = currentSelector(nextSnapshot);
    if (cache.hasValue && isEqualRef.current(cache.value, nextValue)) {
      cache.snapshot = nextSnapshot;
      cache.selector = currentSelector;
      return cache.value;
    }

    cache.hasValue = true;
    cache.snapshot = nextSnapshot;
    cache.selector = currentSelector;
    cache.value = nextValue;
    return nextValue;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSelection, getSelection);
}

export function useBubaiChannel(channelId: string | null | undefined): Channel | undefined {
  return useBubaiSelector(
    useCallback(
      (state) => (channelId ? state.channelMap.get(channelId) : undefined),
      [channelId],
    ),
  );
}

export function useBubaiChannels(): Channel[] {
  return useBubaiSelector(selectChannels);
}

export function useBubaiChannelMap(): ReadonlyMap<string, Channel> {
  return useBubaiSelector(selectChannelMap);
}

export function useBubaiParticipant(
  participantId: string | null | undefined,
): Participant | undefined {
  return useBubaiSelector(
    useCallback(
      (state) => (participantId ? state.participantMap.get(participantId) : undefined),
      [participantId],
    ),
  );
}

export function useBubaiParticipants(): Participant[] {
  return useBubaiSelector(selectParticipants);
}

export function useBubaiParticipantMap(): ReadonlyMap<string, Participant> {
  return useBubaiSelector(selectParticipantMap);
}

export function useBubaiSidebarGroups(): SidebarGroups {
  return useBubaiSelector(selectSidebarGroups);
}

export function useBubaiAsks(): BotmuxPendingAsk[] {
  return useBubaiSelector(selectAsks);
}

export function useBubaiSessions(): BotmuxSession[] {
  return useBubaiSelector(selectSessions);
}

export function useBubaiWsState(): WsConnectionState {
  return useBubaiSelector(selectWsState);
}

export function useBubaiAuth(): BubaiAuthState {
  return useBubaiSelector(selectBubaiAuth, shallowEqual);
}

export function useBubaiStatus(): BubaiStatusState {
  return useBubaiSelector(selectBubaiStatus, shallowEqual);
}

export function useMediaCredentials(): { serverUrl: string | null; authToken: string | null } {
  const store = useContext(BubaiStoreContext);
  const cacheRef = useRef<{
    snapshot: BubaiStateSnapshot | null;
    value: { serverUrl: string | null; authToken: string | null };
  }>({
    snapshot: null,
    value: EMPTY_MEDIA_CREDENTIALS,
  });

  const subscribe = store ? store.subscribe : NOOP_SUBSCRIBE;
  const getSelection = useCallback(() => {
    if (!store) return EMPTY_MEDIA_CREDENTIALS;
    const nextSnapshot = store.getSnapshot();
    const cache = cacheRef.current;
    if (cache.snapshot === nextSnapshot) return cache.value;
    const nextValue = selectMediaCredentials(nextSnapshot);
    cache.snapshot = nextSnapshot;
    if (!shallowEqual(cache.value, nextValue)) {
      cache.value = nextValue;
    }
    return cache.value;
  }, [store]);

  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

export function useBubai(): BubaiContextValue {
  const state = useBubaiSelector(selectSnapshot);
  const actions = useBubaiActions();
  return useMemo<BubaiContextValue>(
    () => ({
      hydrated: state.hydrated,
      serverUrl: state.serverUrl,
      authToken: state.authToken,
      authUser: state.authUser,
      authRequired: state.authRequired,
      organizations: state.organizations,
      activeOrgId: state.activeOrgId,
      currentUserId: state.currentUserId,
      wsState: state.wsState,
      instance: state.instance,
      sidebarGroups: state.sidebarGroups,
      channels: state.channels,
      participants: state.participants,
      sessions: state.sessions,
      asks: state.asks,
      botmuxConnected: state.botmuxConnected,
      isLoading: state.isLoading,
      error: state.error,
      ...actions,
    }),
    [state, actions],
  );
}
