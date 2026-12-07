import { enqueue, readOutbox, removeFromOutbox, updateEntry, type OutgoingMessage } from './outbox';
import { drainOutbox, type SendResult } from './drainOutbox';
import { uploadStaged, removeStaged } from '../services/pickAttachments';
import { cached, saveSnapshot, settleQueued } from './localTimeline';
import { coalescedRefresh } from './coalescedRefresh';
import { checkSessionResponse, onSessionExpired } from '@/services/sessionExpiry';
import { deviceIsRegistered, migrateLegacyDevice, registerDevice, unregisterDevice } from '@/services/pushNotifications';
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
} from '@buzz-botmux/chat-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Alert, AppState, Platform, type AppStateStatus } from 'react-native';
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

interface BubaiContextValue {
  hydrated: boolean;
  serverUrl: string | null;
  authToken: string | null;
  authUser: MobileAuthUser | null;
  authRequired: boolean;
  organizations: MobileAuthOrg[];
  activeOrgId: string | null;
  currentUserId: string;
  client: BubaiClient | null;
  wsState: WsConnectionState;
  instance: InstanceInfo | null;
  sidebarGroups: NonNullable<BootstrapPayload['sidebarGroups']>;
  channels: Channel[];
  participants: Participant[];
  sessions: BotmuxSession[];
  asks: BotmuxPendingAsk[];
  botmuxConnected: boolean;
  isLoading: boolean;
  error: string | null;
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

const BubaiContext = createContext<BubaiContextValue | null>(null);
const MediaCredentials = createContext<Pick<BubaiContextValue, 'serverUrl' | 'authToken'>>({ serverUrl: null, authToken: null });

export function useMediaCredentials() {
  return useContext(MediaCredentials);
}

export function BubaiProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [hydrated, setHydrated] = useState(false);
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<MobileAuthUser | null>(null);
  const [organizations, setOrganizations] = useState<MobileAuthOrg[]>([]);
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
      setOrganizations([]);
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
    setOrganizations(orgs);
    SecureStore.setItem(tokenKey(url)+'.identity',JSON.stringify({token,user:session.user,orgs,orgId:resolvedOrgId}));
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
        const identity = SecureStore.getItem(tokenKey(resolvedUrl)+'.identity');
        if (identity) {
          const prior = JSON.parse(identity);
          if (prior.token===savedToken) {
            if (prior.user?.id) migrateLegacyDevice(tokenKey(resolvedUrl) + '.push', prior.user.id);
            setAuthUser(prior.user); setOrganizations(prior.orgs); setActiveOrgId(prior.orgId);
            if (localInstance) setHydrated(true);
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

  useEffect(() => onSessionExpired((serverUrl, authToken) => {
        const active = activeCredentials.current;
        if (selectedUrl.current === serverUrl &&
            active.serverUrl === serverUrl && active.authToken === authToken) {
          activeCredentials.current = { serverUrl, authToken: null };
          ++authRevision.current;
          setAuthToken(null);
          setAuthUser(null);
          setOrganizations([]);
          setActiveOrgId(null);
          queryClient.clear();
          void clearSavedSession(serverUrl);
          Alert.alert('登录已过期', '请重新登录以继续。');
        }
  }), [queryClient]);

  const client = useMemo(() => {
    if (!serverUrl) return null;
    return new BubaiClient({
      baseUrl: serverUrl, token: authToken || undefined,
      fetchImpl: async (url, init) => {
        const res = await fetch(url, init);
        checkSessionResponse(res.status, serverUrl, authToken);
        return res;
      },
    });
  }, [authToken, queryClient, serverUrl]);

  const discovery = useQuery({
    queryKey: ['instance', serverUrl],
    enabled: hydrated && Boolean(client),
    queryFn: async () => {
      const info=await client!.getInstance();
      saveSnapshot(JSON.stringify(['instance',serverUrl]),info);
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
  const activeOutbox = useRef<{key: string; worker: ReturnType<typeof drainOutbox>} | null>(null);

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
          case 'presence.updated':
            return Array.isArray(event.payload?.participants)
              ? { ...prev, participants: event.payload.participants }
              : prev;
          case 'sessions.updated': {
            const raw = event.payload as { sessions?: BotmuxSession[] } | BotmuxSession[] | null;
            const nextSessions = Array.isArray(raw)
              ? raw
              : Array.isArray(raw?.sessions)
                ? raw.sessions
                : null;
            return nextSessions ? { ...prev, sessions: nextSessions } : prev;
          }
          case 'asks.updated': {
            const raw = event.payload as { asks?: BotmuxPendingAsk[] } | BotmuxPendingAsk[] | null;
            const nextAsks = Array.isArray(raw)
              ? raw
              : Array.isArray(raw?.asks)
                ? raw.asks
                : null;
            return nextAsks ? { ...prev, asks: nextAsks } : prev;
          }
          case 'message.created': {
            const msg = event.payload;
            if (!prev.channels.some((c) => c.id === msg.channelId)) {
              needsBootstrapRefresh = true;
              return prev;
            }
            const isOwnHumanMessage =
              msg.senderRole === 'human' && msg.senderId === currentUserId;
            return {
              ...prev,
              channels: prev.channels.map((c) => {
                if (c.id !== msg.channelId) return c;
                const lastMessageAt = Math.max(c.lastMessageAt ?? 0, msg.createdAt);
                if (isOwnHumanMessage) {
                  return c.lastMessageAt === lastMessageAt ? c : { ...c, lastMessageAt };
                }
                if (msg.threadId) {
                  return {
                    ...c,
                    lastMessageAt,
                    threadUnreadCount: (c.threadUnreadCount || 0) + 1,
                  };
                }
                return {
                  ...c,
                  lastMessageAt,
                  unreadCount: (c.unreadCount || 0) + 1,
                  firstUnreadMessageId: c.unreadCount ? c.firstUnreadMessageId : msg.id,
                };
              }),
            };
          }
          case 'channel.created': {
            if (prev.channels.some((c) => c.id === event.payload.id)) return prev;
            return { ...prev, channels: [...prev.channels, event.payload] };
          }
          case 'channel.members.updated': {
            if (!prev.channels.some((c) => c.id === event.payload.channelId)) {
              needsBootstrapRefresh = true;
              return prev;
            }
            const ids = new Set<string>();
            for (const m of event.payload.members || []) {
              if (m.userId) ids.add(m.userId);
              if (m.agentId) ids.add(m.agentId);
            }
            if (event.payload.ownerId) ids.add(event.payload.ownerId);
            return {
              ...prev,
              channels: prev.channels.map((c) =>
                c.id === event.payload.channelId ? { ...c, memberIds: Array.from(ids) } : c,
              ),
            };
          }
          case 'channel.updated': {
            if (prev.channels.some((c) => c.id === event.payload.id)) {
              return {
                ...prev,
                channels: prev.channels.map((c) =>
                  c.id === event.payload.id ? { ...c, ...event.payload } : c,
                ),
              };
            }
            if (
              event.payload.kind === 'dm' &&
              event.payload.dmKey?.split('|').includes(`u:${currentUserId}`)
            ) {
              return {
                ...prev,
                channels: [
                  ...prev.channels,
                  { ...event.payload, unreadCount: event.payload.unreadCount || 0 },
                ],
              };
            }
            return prev;
          }
          case 'channel.deleted':
            return { ...prev, channels: prev.channels.filter(c => c.id !== event.payload.id) };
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
          if (authToken && retrySession.current) void hydrateSessionAndOrgs(client.baseUrl, authToken).catch(error => setSessionError(String(error)));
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
    if (authRevision.current !== revision) throw new Error('服务器选择已更新');
    selectedUrl.current = normalized;
    SecureStore.setItem(SERVER_URL_KEY, normalized);
    setAuthToken(token);
    setAuthUser(null);
    setOrganizations([]);
    setActiveOrgId(null);
    setSessionError(null);
    setInstance(info);
    saveSnapshot(JSON.stringify(["instance",normalized]),info);
    setServerUrl(normalized);
    const session = token ? await hydrateSessionAndOrgs(normalized, token) : null;
    return { ...info, signedIn: Boolean(session) };
  }, [hydrateSessionAndOrgs]);

  const disconnectServer = useCallback(async () => {
    ++authRevision.current;
    await Promise.all([
      SecureStore.deleteItemAsync(SERVER_URL_KEY).catch(() => {}),
      serverUrl && clearSavedSession(serverUrl),
    ]);
    selectedUrl.current = null;
    setServerUrl(null);
    setAuthToken(null);
    setAuthUser(null);
    setOrganizations([]);
    setActiveOrgId(null);
    setInstance(null);
  }, [serverUrl]);

  const sendEmailOtp = useCallback(
    async (email: string) => {
      if (!serverUrl) throw new Error('Not connected to server');
      await mobileSendEmailOtp(serverUrl, email);
    },
    [serverUrl],
  );

  const completeMobileLogin = useCallback(
    async (token: string) => {
      if (!serverUrl || serverUrl !== selectedUrl.current) throw new Error('服务器选择已更新');
      await Promise.all([
        SecureStore.setItemAsync(SERVER_URL_KEY, serverUrl).catch(() => {}),
        SecureStore.setItemAsync(tokenKey(serverUrl), token).catch(() => {}),
      ]);
      await hydrateSessionAndOrgs(serverUrl, token);
      await queryClient.invalidateQueries({ queryKey: ['bootstrap'] });
    },
    [hydrateSessionAndOrgs, queryClient, serverUrl],
  );

  const signInWithOtp = useCallback(
    async (email: string, otp: string) => {
      if (!serverUrl) throw new Error('Not connected to server');
      const session = await mobileSignInWithEmailOtp(serverUrl, email, otp);
      await completeMobileLogin(session.token);
    },
    [completeMobileLogin, serverUrl],
  );

  const signInWithPassword = useCallback(
    async (email: string, password: string) => {
      if (!serverUrl) throw new Error('Not connected to server');
      const session = await mobileSignInWithPassword(serverUrl, email, password);
      await completeMobileLogin(session.token);
    },
    [completeMobileLogin, serverUrl],
  );

  const signUpWithPassword = useCallback(
    async (email: string, password: string, name: string) => {
      if (!serverUrl) throw new Error('Not connected to server');
      const session = await mobileSignUpWithPassword(serverUrl, email, password, name);
      if (!session) return false;
      await completeMobileLogin(session.token);
      return true;
    },
    [completeMobileLogin, serverUrl],
  );

  const reloadAccount = useCallback(async () => {
    if (serverUrl && authToken) await hydrateSessionAndOrgs(serverUrl, authToken);
    await queryClient.invalidateQueries({ queryKey: ['bootstrap'] });
  }, [serverUrl, authToken, queryClient, hydrateSessionAndOrgs]);
  const pendingOrgChange = useRef(Promise.resolve());
  const switchOrganization = useCallback(
    (orgId: string) => {
      const switchWorkspace = async () => {
        const sessionIsCurrent = () => selectedUrl.current === serverUrl &&
          activeCredentials.current.authToken === authToken;
        if (!serverUrl || !authToken || !sessionIsCurrent()) throw new Error('请先登录');

        await mobileSetActiveOrganization(serverUrl, authToken, orgId);
        if (!sessionIsCurrent()) throw new Error('登录状态已更新');
        // An older cold-start session lookup must not restore the previous workspace.
        ++authRevision.current;
        const identityKey = tokenKey(serverUrl) + '.identity';
        const identity = SecureStore.getItem(identityKey);
        if (identity) SecureStore.setItem(identityKey, JSON.stringify({ ...JSON.parse(identity), orgId }));
        setActiveOrgId(orgId);
        await queryClient.invalidateQueries({ queryKey: ['bootstrap', serverUrl, currentUserId, orgId] });
      };
      // A menu selection and notification tap can race on the same server-side session.
      const change = pendingOrgChange.current.then(switchWorkspace);
      pendingOrgChange.current = change.catch(() => {});
      return change;
    },
    [authToken, currentUserId, queryClient, serverUrl],
  );

  const notificationRegistration = useCallback(async () => Boolean(serverUrl && authUser &&
    await deviceIsRegistered(tokenKey(serverUrl) + '.push', authUser.id)), [serverUrl, authUser]);

  const setNotificationsEnabled = useCallback(async (enabled: boolean) => {
    if (!client || !serverUrl || !authUser) throw new Error('请先登录');
    const key = tokenKey(serverUrl) + '.push';
    if (enabled) await registerDevice(client, key, authUser.id);
    else await unregisterDevice(client, key, authUser.id);
  }, [serverUrl, authUser, client]);

  const signOut = useCallback(async () => {
    if (client && serverUrl && authToken) {
      if (authUser) await unregisterDevice(client, tokenKey(serverUrl) + '.push', authUser.id);
      await mobileSignOut(serverUrl, authToken);
    }
    ++authRevision.current;
    if (serverUrl) await clearSavedSession(serverUrl);
    setAuthToken(null);
    setAuthUser(null);
    setOrganizations([]);
    setActiveOrgId(null);
    queryClient.clear();
  }, [authUser, authToken, client, queryClient, serverUrl]);

  const refreshBootstrap = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: bootstrapQueryKey });
  }, [bootstrapQueryKey, queryClient]);

  const upsertChannel = useCallback(
    (channel: Channel) => {
      const addedAt = Date.now();
      setLocalChannels((prev) => {
        const base = prev.key === bootstrapKeyId ? prev.items : [];
        const exists = base.some((entry) => entry.channel.id === channel.id);
        const items = exists
          ? base.map((entry) =>
              entry.channel.id === channel.id
                ? { channel: { ...entry.channel, ...channel }, addedAt }
                : entry,
            )
          : [...base, { channel, addedAt }];
        return { key: bootstrapKeyId, items };
      });
      queryClient.setQueryData<BootstrapPayload>(bootstrapQueryKey, (old) => {
        if (!old) return old;
        const exists = old.channels.some((c) => c.id === channel.id);
        const channels = exists
          ? old.channels.map((c) => (c.id === channel.id ? { ...c, ...channel } : c))
          : [...old.channels, channel];
        const next = { ...old, channels };
        saveSnapshot(bootstrapKeyId, { ...next, sessions: [], asks: [] });
        return next;
      });
    },
    [bootstrapKeyId, bootstrapQueryKey, queryClient],
  );

  const removeChannel = useCallback(
    (channelId: string) => {
      setLocalChannels((prev) => {
        if (prev.key !== bootstrapKeyId || !prev.items.length) return prev;
        const items = prev.items.filter((entry) => entry.channel.id !== channelId);
        return items.length === prev.items.length ? prev : { key: bootstrapKeyId, items };
      });
      queryClient.setQueryData<BootstrapPayload>(bootstrapQueryKey, (old) => {
        if (!old) return old;
        const channels = old.channels.filter((c) => c.id !== channelId);
        if (channels.length === old.channels.length) return old;
        const next = { ...old, channels };
        saveSnapshot(bootstrapKeyId, { ...next, sessions: [], asks: [] });
        return next;
      });
    },
    [bootstrapKeyId, bootstrapQueryKey, queryClient],
  );

  const answerAsk = useCallback(
    async (ask: BotmuxPendingAsk, optionKey: string) => {
      if (!client) return;
      await client.answerAsk({
        askId: ask.askId,
        larkAppId: ask.larkAppId,
        selections: [[optionKey]],
        by: currentUserId,
      });
      await refreshBootstrap();
    },
    [client, currentUserId, refreshBootstrap],
  );

  const sendTyping = useCallback((channelId: string) => {
    wsHandleRef.current?.send({ type: 'typing.start', payload: { channelId, userId: currentUserId } });
  }, [currentUserId]);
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
    return () => { worker.close(); activeOutbox.current = null; };
  }, [outboxKey, currentUserId, wsState, canQueryWorkspace, serverUrl, activeOrgId, client, authUser, hydrateSessionAndOrgs]);

  const sendWsMessage = useCallback<BubaiContextValue['sendWsMessage']>(async payload => {
    const workspace = queryClient.getQueryData<BootstrapPayload>(bootstrapQueryKey);
    const channel = workspace?.channels.find(ch => ch.id === payload.channelId);
    if (channel?.kind !== 'dm' && channel?.memberIds && workspace && client) {
      const outsiders = findMentionedNonMemberAgents(payload.content, workspace.participants, new Set(channel.memberIds));
      if (outsiders.length) {
        const invite = await new Promise<'invite' | 'send' | 'cancel'>(resolve =>
          Alert.alert('提到了频道外的 Agent', outsiders.map(agent => agent.name).join('、'), [
            { text: '取消', style: 'cancel', onPress: () => resolve('cancel') },
            { text: '仅发送', onPress: () => resolve('send') },
            { text: '邀请并发送', onPress: () => resolve('invite') },
          ], { cancelable: true, onDismiss: () => resolve('cancel') }));
        if (invite === 'cancel') throw new Error('已取消发送');
        if (invite === 'invite') await Promise.all(outsiders.map(agent => client.upsertChannelMember(channel.id, { agentId: agent.id })));
      }
    }
    enqueue(outboxKey, payload);
    const active = activeOutbox.current;
    return active?.key === outboxKey ? active.worker.attempt(payload.messageId) : 'queued';
  }, [currentUserId, client, bootstrapQueryKey, queryClient, outboxKey]);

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
      return rootId ? client.markThreadRead(channelId, rootId, currentUserId)
        : client.markChannelRead(channelId, currentUserId);
    }, () => refreshWorkspaceSoon.current());
    scheduleRead.current = (channelId, rootId) => reads.schedule(JSON.stringify([channelId, rootId]));
    return () => { reads.close(); scheduleRead.current = () => {}; };
  }, [client, currentUserId, activeOrgId]);
  const markThreadRead = useCallback((channelId: string, rootId: string) => {
    scheduleRead.current(channelId, rootId);
  }, []);

  const clearChannelUnread = useCallback(
    (channelId: string) => {
      queryClient.setQueryData<BootstrapPayload>(bootstrapQueryKey, (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          channels: prev.channels.map((c) =>
            c.id === channelId ? { ...c, unreadCount: 0, markedUnread: false } : c,
          ),
        };
      });
      scheduleRead.current(channelId);
    },
    [bootstrapQueryKey, queryClient],
  );

  const data = bootstrapQuery.data;
  const channels = useMemo(() => {
    const remote = data?.channels ?? [];
    if (localChannels.key !== bootstrapKeyId || !localChannels.items.length) return remote;
    const remoteIds = new Set(remote.map((c) => c.id));
    const extras = localChannels.items
      .map((entry) => entry.channel)
      .filter((c) => !remoteIds.has(c.id));
    return extras.length ? [...remote, ...extras] : remote;
  }, [bootstrapKeyId, data?.channels, localChannels]);

  const value = useMemo<BubaiContextValue>(
    () => ({
      hydrated: hydrated && !(serverUrl && !discovery.isError && !instance),
      serverUrl,
      authToken,
      authUser,
      authRequired,
      organizations,
      activeOrgId,
      currentUserId,
      client,
      wsState,
      instance,
      sidebarGroups: data?.sidebarGroups ?? [],
      channels,
      participants: data?.participants ?? [],
      sessions: data?.sessions ?? [],
      asks: data?.asks ?? [],
      botmuxConnected: Boolean(data?.botmuxStatus?.authenticated ?? instance?.botmux?.authenticated),
      isLoading: bootstrapQuery.isLoading,
      error: sessionError ?? discovery.error?.message ?? (bootstrapQuery.error instanceof Error ? bootstrapQuery.error.message : null),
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
      activeOrgId,
      answerAsk,
      authRequired,
      authToken,
      authUser,
      discovery.isError,
      discovery.error,
      sessionError,
      bootstrapQuery.error,
      bootstrapQuery.isLoading,
      channels,
      markThreadRead,
      clearChannelUnread,
      client,
      connectToServer,
      currentUserId,
      data,
      disconnectServer,
      hydrated,
      instance,
      organizations,
      refreshBootstrap,
      upsertChannel,
      removeChannel,
      sendEmailOtp,
      sendTyping,
      sendWsMessage,
      serverUrl,
      signInWithOtp,
      signInWithPassword,
      notificationRegistration,
      setNotificationsEnabled,
      signOut,
      signUpWithPassword,
      subscribeWsEvents,
      reloadAccount,
      switchOrganization,
      wsState,
    ],
  );

  const media = useMemo(() => ({ serverUrl, authToken }), [serverUrl, authToken]);
  return <BubaiContext.Provider value={value}>
    <MediaCredentials.Provider value={media}>{children}</MediaCredentials.Provider>
  </BubaiContext.Provider>;
}

export function useBubai(): BubaiContextValue {
  const ctx = useContext(BubaiContext);
  if (!ctx) throw new Error('useBubai must be used inside BubaiProvider');
  return ctx;
}
