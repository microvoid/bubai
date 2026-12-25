import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { DotPattern } from '../../design-system/magic';
import { LanguageSelect, useLocale } from '../../shared/i18n';
import { useAppearance } from '../../shared/theme/service';
import {
  AuthContext,
  useBubaiAuth,
  type AuthContextValue,
  type AuthOrgSummary,
  type AuthUserSummary,
} from './AuthContext';
import { AuthForm } from './AuthForms';
import {
  AUTH_SERVER_HTTP,
  authClient,
  desktopAuthFetch,
  setDesktopBearerToken,
  syncDesktopBridgeSession,
  type InstanceAuthInfo,
} from './auth-client';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen, StudioBrandMark } from './OnboardingScreen';
import { clearAccountHistory } from '../messages/channel-history-storage';
import { forgetLastChannels } from '../channel-navigation/last-channel';
import { parseWorkspaceRoute } from '../channel-navigation/workspace-route';
import { ServerSettings } from './ServerSettings';
import { isTauriDesktop } from '../../shared/desktop-bridge';
import { identifyUser, resetTelemetry, trackEvent } from '../../shared/telemetry';
import { SessionExpiredOverlay } from './SessionExpiredOverlay';
import {
  isHomeEnabledByEnv,
  isHomePathname,
  isLoginPathname,
  shouldRenderHomePage,
  WORKSPACE_ENTRY_PATH,
} from '../home/home-route';

const loadHomePage = () =>
  import('../home/HomePage').then((mod) => ({ default: mod.HomePage }));
const HomePage = lazy(loadHomePage);

const DeviceApproveView = lazy(() =>
  import('./DeviceApproveView').then((mod) => ({ default: mod.DeviceApproveView })),
);
const InviteLanding = lazy(() =>
  import('./InviteLanding').then((mod) => ({ default: mod.InviteLanding })),
);
const OnboardingSetup = lazy(() =>
  import('./OnboardingSetup').then((mod) => ({ default: mod.OnboardingSetup })),
);

const BUILD_HOME_ENABLED = isHomeEnabledByEnv(import.meta.env.VITE_HOME_ENABLED);

export { useBubaiAuth, type AuthContextValue, type AuthOrgSummary, type AuthUserSummary };

function parseInviteIdFromLocation(): string | null {
  const match = window.location.pathname.match(/^\/invite\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]!) : null;
}

function parseDeviceRouteFromLocation(): { active: boolean; userCode: string } {
  if (!/^\/device\/?$/.test(window.location.pathname)) {
    return { active: false, userCode: '' };
  }
  const params = new URLSearchParams(window.location.search);
  const code = params.get('user_code') || params.get('code') || '';
  return { active: true, userCode: code.trim().toUpperCase() };
}

export function isTransientSessionError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') {
      if (status === 401 || status === 403) return false;
      return status === 0 || status === 408 || status === 429 || status >= 500;
    }
  }
  return true;
}

export function AuthGate({ children }: { children: ReactNode }) {
  useAppearance();
  const { ready: localeReady } = useLocale();
  const { t } = useTranslation(['auth', 'common']);
  const [instanceInfo, setInstanceInfo] = useState<InstanceAuthInfo | null>(null);
  const {
    data: sessionData,
    isPending: sessionPending,
    error: sessionError,
    refetch: refetchSession,
  } = authClient.useSession();
  const [hasResolvedSession, setHasResolvedSession] = useState(false);
  const [lastKnownSession, setLastKnownSession] = useState<{
    user: AuthUserSummary;
    orgId: string | null;
  } | null>(null);
  const [organizations, setOrganizations] = useState<AuthOrgSummary[]>([]);
  const [loadedOrgsForUserId, setLoadedOrgsForUserId] = useState<string | null>(null);
  const [orgRevision, setOrgRevision] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [expiredScope, setExpiredScope] = useState<{
    userId: string; organizationId: string | null; channelId: string | null;
  } | null>(null);
  const [workspaceGeneration, setWorkspaceGeneration] = useState(0);
  const [inviteId, setInviteId] = useState<string | null>(() => parseInviteIdFromLocation());
  const [deviceRouteActive, setDeviceRouteActive] = useState<boolean>(
    () => parseDeviceRouteFromLocation().active,
  );
  const [deviceInitialCode] = useState<string>(() => parseDeviceRouteFromLocation().userCode);
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);
  const [authFormMode, setAuthFormMode] = useState<'otp' | 'password'>('otp');

  useEffect(() => {
    const syncLocation = () => {
      setPathname(window.location.pathname);
      setInviteId(parseInviteIdFromLocation());
      setDeviceRouteActive(parseDeviceRouteFromLocation().active);
    };
    window.addEventListener('popstate', syncLocation);
    return () => window.removeEventListener('popstate', syncLocation);
  }, []);

  const navigatePath = useCallback((nextPath: string, replace = false) => {
    const current = window.location.pathname + window.location.search;
    if (current !== nextPath) {
      if (replace) {
        window.history.replaceState({}, '', nextPath);
      } else {
        window.history.pushState({}, '', nextPath);
      }
    }
    setPathname(window.location.pathname);
    setInviteId(parseInviteIdFromLocation());
    setDeviceRouteActive(parseDeviceRouteFromLocation().active);
  }, []);

  // Track last focused element before SessionExpiredOverlay (ported from Buzz LaunchSignIn)
  const savedFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (
      BUILD_HOME_ENABLED &&
      !isTauriDesktop() &&
      isHomePathname(pathname) &&
      !deviceRouteActive &&
      !inviteId &&
      !signingOut
    ) {
      // Preload HomePage chunk in parallel with /api/instance so `/` renders
      // immediately once instanceHomeEnabled === true resolves (without
      // flashing HomePage when a self-hosted instance sets homeEnabled=false).
      void loadHomePage();
    }
  }, [pathname, deviceRouteActive, inviteId, signingOut]);

  useEffect(() => {
    let cancelled = false;
    desktopAuthFetch(`${AUTH_SERVER_HTTP}/api/instance?authOnly=1`, { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: Partial<InstanceAuthInfo> | null) => {
        if (cancelled) return;
        setInstanceInfo({
          name: data?.name || 'BubAI',
          authRequired: Boolean(data?.authRequired),
          emailAndPasswordEnabled:
            data?.emailAndPasswordEnabled !== undefined
              ? Boolean(data.emailAndPasswordEnabled)
              : true,
          homeEnabled:
            data?.homeEnabled !== undefined ? Boolean(data.homeEnabled) : true,
          waitlistEnabled: Boolean(data?.waitlistEnabled),
        });
      })
      .catch(() => {
        if (!cancelled) {
          setInstanceInfo({
            name: 'BubAI',
            authRequired: true,
            emailAndPasswordEnabled: true,
            homeEnabled: BUILD_HOME_ENABLED,
            waitlistEnabled: false,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const liveUser: AuthUserSummary | null = useMemo(
    () =>
      sessionData?.user
        ? {
            id: sessionData.user.id,
            name: sessionData.user.name,
            email: sessionData.user.email,
            image: sessionData.user.image ?? null,
          }
        : null,
    [
      sessionData?.user?.id,
      sessionData?.user?.name,
      sessionData?.user?.email,
      sessionData?.user?.image,
    ],
  );
  const liveOrgId =
    (sessionData?.session as { activeOrganizationId?: string | null } | undefined)
      ?.activeOrganizationId ?? null;

  const transientSessionError = isTransientSessionError(sessionError);
  const preserveSessionOnOutage = Boolean(
    !signingOut && !liveUser && transientSessionError && lastKnownSession,
  );
  const user: AuthUserSummary | null = liveUser ?? (preserveSessionOnOutage ? lastKnownSession!.user : null);

  useEffect(() => {
    if (liveUser) {
      setLastKnownSession((prev) =>
        prev &&
        prev.user.id === liveUser.id &&
        prev.user.name === liveUser.name &&
        prev.user.email === liveUser.email &&
        prev.user.image === liveUser.image &&
        prev.orgId === liveOrgId
          ? prev
          : { user: liveUser, orgId: liveOrgId },
      );
    } else if (!sessionPending && !transientSessionError) {
      setLastKnownSession(null);
    }
  }, [liveUser, liveOrgId, sessionPending, transientSessionError]);

  // Auto-retry session fetch during transient server restarts (502/503/network errors)
  // so Web recovers seamlessly without forcing a re-login.
  useEffect(() => {
    if (!transientSessionError || liveUser || signingOut) return;
    const timer = window.setTimeout(() => {
      void refetchSession();
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [transientSessionError, liveUser, signingOut, sessionError, refetchSession]);

  const userIdRef = useRef(user?.id);
  userIdRef.current = user?.id;
  const viewerOrganizations = useMemo(() =>
    user && user.id === loadedOrgsForUserId ? organizations : [], [user?.id, loadedOrgsForUserId, organizations]);

  const sessionOrgId = liveUser ? liveOrgId : (preserveSessionOnOutage ? lastKnownSession!.orgId : null);
  const sessionExpired = Boolean(expiredScope && expiredScope.userId === user?.id);
  // A renewed session starts without a workspace. Keep the old composer mounted
  // behind the lock screen until the workspace and channel are reauthorized.
  const activeOrgId = sessionExpired ? expiredScope!.organizationId : sessionOrgId;

  useEffect(() => {
    if (sessionPending || !isTauriDesktop()) return;
    // Do not tear down the local bridge on transient server restarts / 502 / network errors.
    if (!signingOut && !sessionExpired && !user?.id && sessionError) return;
    void syncDesktopBridgeSession(!signingOut && !sessionExpired ? user?.id ?? null : null)
      .catch(error => console.warn('[DesktopBridge] session startup failed:', error));
  }, [user?.id, sessionPending, sessionError, signingOut, sessionExpired]);

  const refreshOrganizations = useCallback(async (preferredActiveOrgId?: string | null) => {
    if (!user) {
      setOrganizations([]);
      setLoadedOrgsForUserId(null);
      return;
    }
    const targetUserId = user.id;
    try {
      const res = await authClient.organization.list();
      if (userIdRef.current !== targetUserId) return;
      if (res.error) {
        if (loadedOrgsForUserId !== targetUserId) {
          setOrganizations([]);
          setLoadedOrgsForUserId(targetUserId);
        }
        return;
      }
      const list = Array.isArray(res.data) ? (res.data as AuthOrgSummary[]) : [];
      // Auto-activate first organization if user has orgs but none is active yet
      const effectiveActiveOrgId = preferredActiveOrgId ?? activeOrgId;
      if (list.length > 0 && !effectiveActiveOrgId) {
        await authClient.organization.setActive({ organizationId: list[0]!.id });
        await refetchSession();
      }
      if (userIdRef.current !== targetUserId) return;
      setOrganizations(list);
      setLoadedOrgsForUserId(targetUserId);
    } catch {
      if (userIdRef.current === targetUserId && loadedOrgsForUserId !== targetUserId) {
        setOrganizations([]);
        setLoadedOrgsForUserId(targetUserId);
      }
    }
  }, [user, activeOrgId, refetchSession]);

  useEffect(() => {
    if (sessionPending) return;
    setHasResolvedSession(true);
    void refreshOrganizations();
  }, [user?.id, sessionPending]);

  const appOpenedTrackedRef = useRef(false);
  useEffect(() => {
    if (appOpenedTrackedRef.current || sessionPending || !instanceInfo) return;
    appOpenedTrackedRef.current = true;
    trackEvent('app_opened', {
      cold_start_ms: typeof performance !== 'undefined' ? Math.round(performance.now()) : undefined,
      is_authenticated: Boolean(user?.id),
    });
  }, [sessionPending, instanceInfo, user?.id]);

  const hadAuthenticatedUserRef = useRef(false);
  useEffect(() => {
    if (user?.id) {
      hadAuthenticatedUserRef.current = true;
      identifyUser(user.id, activeOrgId);
    } else if (!sessionPending && !transientSessionError && hadAuthenticatedUserRef.current) {
      hadAuthenticatedUserRef.current = false;
      resetTelemetry();
    }
  }, [user?.id, activeOrgId, sessionPending, transientSessionError]);

  // Listen for 401 unauthorized events mid-session (ported from Buzz LaunchSignIn)
  useEffect(() => {
    if (!instanceInfo?.authRequired || !user) return;
    const onUnauthorized = () => {
      if (document.activeElement instanceof HTMLElement) {
        savedFocusRef.current = document.activeElement;
      }
      setExpiredScope(scope => scope?.userId === user.id ? scope : {
        userId: user.id, organizationId: activeOrgId,
        channelId: parseWorkspaceRoute(window.location).channelId,
      });
    };
    window.addEventListener('bubai:unauthorized', onUnauthorized);
    return () => window.removeEventListener('bubai:unauthorized', onUnauthorized);
  }, [instanceInfo?.authRequired, user?.id, activeOrgId]);

  const switchOrganization = useCallback(
    async (orgId: string) => {
      await authClient.organization.setActive({ organizationId: orgId });
      await refetchSession();
      setOrgRevision((r) => r + 1);
    },
    [refetchSession],
  );

  const refreshSession = useCallback(async () => {
    await refetchSession();
  }, [refetchSession]);

  const signOut = useCallback(async () => {
    setExpiredScope(null);
    setLastKnownSession(null);
    setAuthFormMode('otp');
    setSigningOut(true);
    resetTelemetry();
    hadAuthenticatedUserRef.current = false;
    try {
      await syncDesktopBridgeSession(null);
      await authClient.signOut();
      await setDesktopBearerToken(null);
      if (user?.id) {
        forgetLastChannels(user.id);
        await clearAccountHistory(user.id);
      }
      await refetchSession();
      setOrganizations([]);
    } finally {
      setSigningOut(false);
    }
  }, [refetchSession, user?.id]);

  const resumeWorkspace = async () => {
    if (!expiredScope) return;
    const session = await authClient.getSession();
    if (!session.data?.user) return;
    let channelStillAllowed = false;
    try {
      if (session.data.user.id === expiredScope.userId && expiredScope.organizationId) {
        const result = await authClient.organization.setActive({ organizationId: expiredScope.organizationId });
        if (!result.error && expiredScope.channelId) {
          const query = new URLSearchParams({ channelId: expiredScope.channelId });
          const response = await desktopAuthFetch(`${AUTH_SERVER_HTTP}/api/startup?${query}`, { credentials: 'include' });
          const grant = response.ok ? await response.json() : null;
          channelStillAllowed = grant?.userId === expiredScope.userId &&
            grant.organizationId === expiredScope.organizationId && grant.channel?.id === expiredScope.channelId;
        }
      }
    } finally {
      // If membership was removed (or cannot be checked), start a new
      // workspace tree. Its normal startup gate will select an allowed channel.
      if (!channelStillAllowed) setWorkspaceGeneration(generation => generation + 1);
      await refetchSession();
      setExpiredScope(null);
      setOrgRevision(revision => revision + 1);
      if (savedFocusRef.current?.isConnected) savedFocusRef.current.focus();
    }
  };

  const activeOrg = useMemo(() => activeOrgId
    ? viewerOrganizations.find(org => org.id === activeOrgId) ?? null
    : viewerOrganizations[0] ?? null, [viewerOrganizations, activeOrgId]);

  const contextValue = useMemo<AuthContextValue>(
    () => ({
      authRequired: Boolean(instanceInfo?.authRequired),
      emailAndPasswordEnabled: Boolean(instanceInfo?.emailAndPasswordEnabled),
      waitlistEnabled: Boolean(instanceInfo?.waitlistEnabled),
      user,
      organizations: viewerOrganizations,
      activeOrg,
      activeOrganizationId: activeOrgId,
      orgRevision,
      switchOrganization,
      refreshOrganizations,
      refreshSession,
      signOut,
    }),
    [
      instanceInfo?.authRequired,
      instanceInfo?.emailAndPasswordEnabled,
      instanceInfo?.waitlistEnabled,
      user,
      viewerOrganizations,
      activeOrg,
      activeOrgId,
      orgRevision,
      switchOrganization,
      refreshOrganizations,
      refreshSession,
      signOut,
    ],
  );

  useEffect(() => {
    if (!isLoginPathname(pathname)) return;
    if (instanceInfo && !instanceInfo.authRequired) {
      navigatePath(WORKSPACE_ENTRY_PATH, true);
      return;
    }
    if (user && !sessionExpired && activeOrgId && organizations.length > 0) {
      navigatePath(WORKSPACE_ENTRY_PATH, true);
    }
  }, [pathname, instanceInfo, user, sessionExpired, activeOrgId, organizations.length, navigatePath]);

  if (!localeReady) {
    return (
      <AuthContext.Provider value={contextValue}>
        <div className={`${styles.landing} ${styles.step}`} data-auth-screen="boot" aria-busy="true">
          <DotPattern size={22} dotRadius={1.05} radialFade topWash />
          <div className={styles.progress}>
            <StudioBrandMark size="lg" />
          </div>
        </div>
      </AuthContext.Provider>
    );
  }

  if (
    shouldRenderHomePage({
      isDesktop: isTauriDesktop(),
      pathname,
      deviceRouteActive,
      inviteId,
      signingOut,
      buildHomeEnabled: BUILD_HOME_ENABLED,
      instanceHomeEnabled: instanceInfo?.homeEnabled,
    })
  ) {
    const canEnterDirectly = Boolean(user) || instanceInfo?.authRequired === false;
    return (
      <AuthContext.Provider value={contextValue}>
        <Suspense
          fallback={
            <div className={`${styles.landing} ${styles.step}`} data-auth-screen="boot">
              <DotPattern size={22} dotRadius={1.05} radialFade topWash />
              <div className={styles.progress}>
                <StudioBrandMark size="lg" />
              </div>
            </div>
          }
        >
          <HomePage
            isAuthenticated={canEnterDirectly}
            waitlistEnabled={Boolean(instanceInfo?.waitlistEnabled)}
            onEnterWorkspace={() => navigatePath(canEnterDirectly ? WORKSPACE_ENTRY_PATH : '/login')}
            onSignIn={() => navigatePath('/login')}
          />
        </Suspense>
      </AuthContext.Provider>
    );
  }

  if (!instanceInfo || signingOut || (!hasResolvedSession && sessionPending)) {
    return (
      <AuthContext.Provider value={contextValue}>
        <div className={`${styles.landing} ${styles.step}`} data-auth-screen="boot">
          <DotPattern size={22} dotRadius={1.05} radialFade topWash />
          <div className={styles.progress}>
            <StudioBrandMark size="lg" />
            <p className="text-body text-subtle">
              {t('auth:connecting', 'Connecting to BubAI...')}
            </p>
          </div>
        </div>
      </AuthContext.Provider>
    );
  }

  if (!instanceInfo.authRequired) {
    return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
  }

  // Better Auth reports anonymous background refreshes as pending too.
  if (user && !activeOrgId && loadedOrgsForUserId !== user.id) {
    return (
      <AuthContext.Provider value={contextValue}>
        <div className={`${styles.landing} ${styles.step}`} data-auth-screen="boot">
          <DotPattern size={22} dotRadius={1.05} radialFade topWash />
          <div className={styles.progress}>
            <StudioBrandMark size="lg" />
            <p className="text-body text-subtle">
              {t('auth:restoringSession', 'Restoring session...')}
            </p>
          </div>
        </div>
      </AuthContext.Provider>
    );
  }

  if (!user && transientSessionError && !signingOut) {
    return (
      <AuthContext.Provider value={contextValue}>
        <div className={`${styles.landing} ${styles.step}`} data-auth-screen="reconnecting">
          <DotPattern size={22} dotRadius={1.05} radialFade topWash />
          <div className={styles.progress}>
            <StudioBrandMark size="lg" />
            <p className="text-body text-subtle">
              {t('auth:reconnecting', 'Server is restarting, reconnecting automatically...')}
            </p>
          </div>
        </div>
      </AuthContext.Provider>
    );
  }

  if (!user) {
    return (
      <AuthContext.Provider value={contextValue}>
        <OnboardingScreen
          screenId="sign-in"
          labelledBy="auth-signin-title"
          headerActions={
            <LanguageSelect
              testId="auth-language-select"
              variant="compact"
              size="sm"
              appearance="inverted"
              align="end"
              showDetectedSystem={false}
            />
          }
          intro={
            <>
              <div className={styles.brandHeader}>
                <StudioBrandMark size="md" />
                <h1 id="auth-signin-title" className="text-heading text-standard">
                  {t('auth:signInToInstance', 'Sign in to {name}', { name: instanceInfo.name })}
                </h1>
              </div>
              <p className="text-body text-subtle">
                {deviceRouteActive
                  ? t('auth:deviceRouteHint', 'Sign in first to approve terminal device authorization')
                  : inviteId
                    ? t('auth:inviteRouteHint', 'Sign in to accept the workspace invitation')
                    : authFormMode === 'password'
                      ? t('auth:passwordModeHint', 'Sign in or create an account with your email and password')
                      : t('auth:otpModeHint', 'Enter your email for a 6-digit one-time code to enter your workspace')}
              </p>
            </>
          }
        >
          <AuthForm
            emailAndPasswordEnabled={instanceInfo.emailAndPasswordEnabled}
            onModeChange={setAuthFormMode}
            onAuthenticated={() => {
              void refetchSession();
            }}
          />
          {isTauriDesktop() && <ServerSettings />}
        </OnboardingScreen>
      </AuthContext.Provider>
    );
  }

  if (deviceRouteActive) {
    return (
      <AuthContext.Provider value={contextValue}>
        <Suspense fallback={null}>
          <DeviceApproveView
            user={user}
            initialUserCode={deviceInitialCode}
            onContinue={() => {
              setDeviceRouteActive(false);
              navigatePath(WORKSPACE_ENTRY_PATH, true);
            }}
          />
        </Suspense>
      </AuthContext.Provider>
    );
  }

  if (inviteId) {
    return (
      <AuthContext.Provider value={contextValue}>
        <Suspense fallback={null}>
          <InviteLanding
            inviteId={inviteId}
            user={user}
            onAccepted={async (acceptedOrgId?: string) => {
              await refetchSession();
              await refreshOrganizations(acceptedOrgId);
              navigatePath(WORKSPACE_ENTRY_PATH, true);
              setOrgRevision((r) => r + 1);
            }}
            onRejected={() => {
              navigatePath(WORKSPACE_ENTRY_PATH, true);
            }}
          />
        </Suspense>
      </AuthContext.Provider>
    );
  }

  if (organizations.length === 0 && (!activeOrgId || loadedOrgsForUserId === user.id)) {
    return (
      <AuthContext.Provider value={contextValue}>
        <Suspense fallback={null}>
          <OnboardingSetup
            user={user}
            onCompleted={async (completedOrgId?: string) => {
              await refetchSession();
              await refreshOrganizations(completedOrgId);
              if (isLoginPathname(window.location.pathname)) {
                navigatePath(WORKSPACE_ENTRY_PATH, true);
              }
              setOrgRevision((r) => r + 1);
            }}
            onSignOut={signOut}
          />
        </Suspense>
      </AuthContext.Provider>
    );
  }

  return (
    <AuthContext.Provider value={contextValue}>
      {sessionExpired && (
        <SessionExpiredOverlay
          emailAndPasswordEnabled={instanceInfo.emailAndPasswordEnabled}
          lockedEmail={user.email}
          onAuthenticated={() => { void resumeWorkspace(); }}
          onSwitchAccount={() => void signOut()}
        />
      )}
      <div
        key={workspaceGeneration}
        className="contents"
        inert={sessionExpired}
        style={sessionExpired ? { visibility: 'hidden' } : undefined}
      >
        {children}
      </div>
    </AuthContext.Provider>
  );
}
