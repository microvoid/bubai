import type { BotmuxSession } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as Linking from 'expo-linking';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type PressableStateCallbackType,
} from 'react-native';
import {
  SafeAreaView,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import {
  BuzzBottomSheet,
  useSheetScrollOffset,
} from '@/components/BuzzBottomSheet';
import { BuzzBadge } from '@/components/BuzzComponents';
import {
  SecondaryHeader,
  SecondaryRow,
  SecondarySection,
  SecondarySheetHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import { displayLabel } from '@/services/displayLabels';
import {
  shallowEqual,
  useBubaiActions,
  useBubaiSelector,
} from '@/store/BubaiProvider';

// Dynamically resolve WebView so pre-linked native binaries degrade cleanly without crashing.
let NativeWebView: React.ComponentType<{
  ref?: React.Ref<unknown>;
  source: { uri: string };
  style?: unknown;
  containerStyle?: unknown;
  originWhitelist?: string[];
  javaScriptEnabled?: boolean;
  domStorageEnabled?: boolean;
  allowsInlineMediaPlayback?: boolean;
  sharedCookiesEnabled?: boolean;
  onError?: (e: { nativeEvent: { description?: string; code?: number } }) => void;
  onHttpError?: (e: { nativeEvent: { statusCode?: number; url?: string } }) => void;
  onLoadEnd?: (e: { nativeEvent: { url?: string; title?: string } }) => void;
}> | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  NativeWebView = require('react-native-webview').WebView;
} catch {
  NativeWebView = null;
}

type TouchKeySpec = {
  label: string;
  a11yKey?: string;
  a11yFallback?: string;
  key: string;
  code: string;
  ctrl?: boolean;
};
type SessionOp = 'restart' | 'close' | 'resume';

const TOUCH_KEYS: readonly TouchKeySpec[] = [
  { label: 'Esc', key: 'Escape', code: 'Escape' },
  { label: 'Ctrl+C', key: 'c', code: 'KeyC', ctrl: true },
  { label: 'Tab', key: 'Tab', code: 'Tab' },
  {
    label: '↑',
    a11yKey: 'common:a11y.upArrow',
    a11yFallback: 'Up arrow',
    key: 'ArrowUp',
    code: 'ArrowUp',
  },
  {
    label: '↓',
    a11yKey: 'common:a11y.downArrow',
    a11yFallback: 'Down arrow',
    key: 'ArrowDown',
    code: 'ArrowDown',
  },
  { label: 'Enter', key: 'Enter', code: 'Enter' },
];

const TOUCH_KEY_HIT_SLOP = { top: 5, bottom: 5, left: 4, right: 4 } as const;

const EMPTY_SESSIONS_LIST: BotmuxSession[] = [];
const ORIGIN_WHITELIST = ['*'];
const MAX_HISTORY_CHARS = 60_000;
const HISTORY_CHUNK_LINES = 40;
const TOUCH_KEY_THROTTLE_MS = 120;

function formatHistoryChunks(raw: string): {
  chunks: string[];
  truncated: boolean;
} {
  let truncated = false;
  let text = raw;
  if (text.length > MAX_HISTORY_CHARS) {
    truncated = true;
    text = text.slice(text.length - MAX_HISTORY_CHARS);
    const firstNewline = text.indexOf('\n');
    if (firstNewline > 0 && firstNewline < 200) {
      text = text.slice(firstNewline + 1);
    }
  }
  const lines = text.split('\n');
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += HISTORY_CHUNK_LINES) {
    chunks.push(lines.slice(i, i + HISTORY_CHUNK_LINES).join('\n'));
  }
  return { chunks, truncated };
}

const historyKeyExtractor = (_: string, index: number) => String(index);

/* ── Title Slot ───────────────────────────────────────────────────────────── */

const TerminalTitleSlot = memo(function TerminalTitleSlot({
  sessionTitle,
  agentName,
  isLive,
  canSwitch,
  expanded,
  onPress,
}: {
  sessionTitle: string;
  agentName?: string;
  isLive: boolean;
  canSwitch: boolean;
  expanded: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const dynamicStyles = useMemo(
    () => ({
      title: { color: tokens.inkPrimary },
      sub: { color: tokens.inkSecondary },
      dot: {
        backgroundColor: isLive ? tokens.statusOnline : tokens.inkSecondary,
      },
      pressed: { backgroundColor: tokens.rowPressedBg },
    }),
    [
      isLive,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.rowPressedBg,
      tokens.statusOnline,
    ],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.titleSlot,
      canSwitch && pressed && dynamicStyles.pressed,
    ],
    [canSwitch, dynamicStyles.pressed],
  );

  const inner = (
    <>
      <View style={styles.titleMainRow}>
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={[buzzTypography.channelTitle, styles.titleText, dynamicStyles.title]}
        >
          {sessionTitle}
        </Text>
        {canSwitch && (
          <Ionicons
            name="chevron-down"
            size={14}
            color={tokens.inkSecondary}
          />
        )}
      </View>
      <View style={styles.titleSubRow}>
        <View
          style={[
            styles.dot,
            dynamicStyles.dot,
            !isLive && styles.dotMuted,
          ]}
        />
        <Text
          numberOfLines={1}
          style={[buzzTypography.caption, styles.subText, dynamicStyles.sub]}
        >
          {agentName || t('agents:terminal.shortLabel', 'Terminal')}
        </Text>
      </View>
    </>
  );

  if (!canSwitch) {
    return <View style={styles.titleSlot}>{inner}</View>;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('agents:terminal.switchSessionLabel', {
        defaultValue: 'Switch session, current {title}',
        title: sessionTitle,
      })}
      accessibilityState={{ expanded }}
      onPress={onPress}
      style={pressableStyle}
    >
      {inner}
    </Pressable>
  );
});

/* ── History & WebView Stages ─────────────────────────────────────────────── */

const HistoryChunkRow = memo(function HistoryChunkRow({
  text,
}: {
  text: string;
}) {
  return (
    <Text style={styles.historyText} selectable>
      {text}
    </Text>
  );
});

const TerminalHistoryView = memo(function TerminalHistoryView({
  historyText,
}: {
  historyText: string | null;
}) {
  const { t } = useTranslation();
  const { chunks, truncated } = useMemo(
    () => formatHistoryChunks(historyText || t('common:status.loading')),
    [historyText, t],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<string>) => <HistoryChunkRow text={item} />,
    [],
  );

  const listHeader = useMemo(
    () =>
      truncated ? (
        <Text style={styles.truncatedNotice}>
          {t('agents:terminal.historyTruncated', {
            defaultValue:
              'Logs truncated to the most recent {size}K characters',
            size: (MAX_HISTORY_CHARS / 1000).toFixed(0),
          })}
        </Text>
      ) : null,
    [t, truncated],
  );

  return (
    <FlatList
      data={chunks}
      keyExtractor={historyKeyExtractor}
      renderItem={renderItem}
      contentContainerStyle={styles.historyContent}
      removeClippedSubviews={Platform.OS === 'android'}
      initialNumToRender={8}
      maxToRenderPerBatch={8}
      windowSize={5}
      ListHeaderComponent={listHeader}
    />
  );
});

const TerminalWebViewStage = memo(function TerminalWebViewStage({
  webViewRef,
  terminalUrl,
  webError,
  onWebError,
  onClearWebError,
}: {
  webViewRef: React.MutableRefObject<{
    injectJavaScript?: (script: string) => void;
  } | null>;
  terminalUrl: string;
  webError: string | null;
  onWebError: (msg: string) => void;
  onClearWebError: () => void;
}) {
  const { t } = useTranslation();
  const source = useMemo(() => ({ uri: terminalUrl }), [terminalUrl]);

  const handleError = useCallback(
    (e: { nativeEvent: { description?: string; code?: number } }) => {
      onWebError(
        e.nativeEvent?.description ||
          t('agents:terminal.pageLoadFailed', 'Failed to load terminal'),
      );
    },
    [onWebError, t],
  );

  const handleLoadEnd = useCallback(
    (e: { nativeEvent: { url?: string; title?: string } }) => {
      onClearWebError();
      const loadedUrl = e.nativeEvent?.url || '';
      // Work around react-native-webview Fabric race on iOS where initial mount loads about:blank.
      if (
        Platform.OS === 'ios' &&
        terminalUrl &&
        (!loadedUrl || loadedUrl === 'about:blank')
      ) {
        webViewRef.current?.injectJavaScript?.(
          `window.location.replace(${JSON.stringify(terminalUrl)}); true;`,
        );
      }
    },
    [onClearWebError, terminalUrl, webViewRef],
  );

  if (!NativeWebView) return null;

  return (
    <View style={styles.darkCanvas}>
      <NativeWebView
        ref={webViewRef}
        source={source}
        originWhitelist={ORIGIN_WHITELIST}
        containerStyle={styles.darkCanvas}
        style={styles.darkCanvas}
        javaScriptEnabled
        domStorageEnabled
        sharedCookiesEnabled
        allowsInlineMediaPlayback
        onError={handleError}
        onLoadEnd={handleLoadEnd}
      />
      {Boolean(webError) && (
        <View
          accessibilityLiveRegion="polite"
          style={[styles.placeholder, styles.errorOverlay]}
        >
          <Ionicons name="warning-outline" size={24} color="#f59e0b" />
          <Text accessibilityRole="alert" style={styles.placeholderText}>
            {webError}
          </Text>
        </View>
      )}
    </View>
  );
});

/* ── Touch Shortcut Bar ───────────────────────────────────────────────────── */

const TouchKeyButton = memo(function TouchKeyButton({
  spec,
  onSend,
}: {
  spec: TouchKeySpec;
  onSend: (spec: TouchKeySpec) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handlePress = useCallback(() => {
    onSend(spec);
  }, [onSend, spec]);

  const dynamicStyles = useMemo(
    () => ({
      btn: {
        backgroundColor: tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
      pressed: { backgroundColor: tokens.rowPressedBg },
      label: { color: tokens.inkPrimary },
    }),
    [tokens.cardBg, tokens.cardBorder, tokens.inkPrimary, tokens.rowPressedBg],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.keyBtn,
      dynamicStyles.btn,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.btn, dynamicStyles.pressed],
  );

  const a11yLabel = spec.a11yKey
    ? t(spec.a11yKey, spec.a11yFallback ?? spec.label)
    : spec.label;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      hitSlop={TOUCH_KEY_HIT_SLOP}
      onPress={handlePress}
      style={pressableStyle}
    >
      <Text
        style={[
          buzzTypography.caption,
          styles.keyLabel,
          dynamicStyles.label,
        ]}
      >
        {spec.label}
      </Text>
    </Pressable>
  );
});

const TerminalShortcutBar = memo(function TerminalShortcutBar({
  bottomInset,
  onSendTouchKey,
}: {
  bottomInset: number;
  onSendTouchKey: (spec: TouchKeySpec) => void;
}) {
  const tokens = useSecondaryTokens();

  const barStyle = useMemo(
    () => ({
      backgroundColor: tokens.pageBg,
      borderTopColor: tokens.divider,
      paddingBottom: Math.max(bottomInset, 8),
    }),
    [bottomInset, tokens.divider, tokens.pageBg],
  );

  return (
    <View style={[styles.shortcutBar, barStyle]}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.shortcutScroll}
      >
        {TOUCH_KEYS.map((spec) => (
          <TouchKeyButton
            key={spec.label}
            spec={spec}
            onSend={onSendTouchKey}
          />
        ))}
      </ScrollView>
    </View>
  );
});

/* ── On-Demand Sheets ─────────────────────────────────────────────────────── */

const TerminalActionsSheet = memo(function TerminalActionsSheet({
  showHistory,
  isClosed,
  busy,
  hasAgent,
  hasTerminalUrl,
  onClose,
  onToggleHistory,
  onRestart,
  onToggleSessionState,
  onOpenAgent,
  onOpenInBrowser,
}: {
  showHistory: boolean;
  isClosed: boolean;
  busy: boolean;
  hasAgent: boolean;
  hasTerminalUrl: boolean;
  onClose: () => void;
  onToggleHistory: () => void;
  onRestart: () => void;
  onToggleSessionState: () => void;
  onOpenAgent: () => void;
  onOpenInBrowser: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleToggleHistory = useCallback(() => {
    onClose();
    onToggleHistory();
  }, [onClose, onToggleHistory]);

  const handleRestart = useCallback(() => {
    onClose();
    onRestart();
  }, [onClose, onRestart]);

  const handleToggleState = useCallback(() => {
    onClose();
    onToggleSessionState();
  }, [onClose, onToggleSessionState]);

  const handleOpenAgent = useCallback(() => {
    onClose();
    onOpenAgent();
  }, [onClose, onOpenAgent]);

  const handleOpenBrowser = useCallback(() => {
    onClose();
    onOpenInBrowser();
  }, [onClose, onOpenInBrowser]);

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('agents:terminal.closeActions', 'Close terminal actions')}
      header={
        <SecondarySheetHeader
          title={t('agents:terminal.actionsTitle', 'Terminal actions')}
          onClose={onClose}
        />
      }
    >
      <View style={styles.sheetBody}>
        <SecondarySection inSheet>
          <SecondaryRow
            icon={showHistory ? 'terminal-outline' : 'time-outline'}
            title={
              showHistory
                ? t('agents:terminal.backToLive', 'Back to live terminal')
                : t('agents:terminal.viewHistory', 'View history logs')
            }
            showChevron={false}
            onPress={handleToggleHistory}
          />
          <SecondaryRow
            icon="refresh-outline"
            title={t('agents:terminal.restartSession', 'Restart session')}
            showChevron={false}
            disabled={busy}
            onPress={handleRestart}
          />
          <SecondaryRow
            icon={isClosed ? 'play-outline' : 'stop-outline'}
            title={
              isClosed
                ? t('agents:terminal.resumeSession', 'Resume session')
                : t('agents:terminal.stopSession', 'Stop session')
            }
            destructive={!isClosed}
            showChevron={false}
            disabled={busy}
            onPress={handleToggleState}
          />
          {hasAgent && (
            <SecondaryRow
              icon="person-circle-outline"
              title={t('agents:terminal.viewAgentProfileGeneric', 'View agent profile')}
              onPress={handleOpenAgent}
            />
          )}
          {hasTerminalUrl && (
            <SecondaryRow
              icon="open-outline"
              title={t('agents:terminal.openInBrowser', 'Open in browser')}
              showChevron={false}
              onPress={handleOpenBrowser}
            />
          )}
        </SecondarySection>
      </View>
    </BuzzBottomSheet>
  );
});

const SessionSwitchRow = memo(function SessionSwitchRow({
  session,
  isCurrent,
  onSelect,
}: {
  session: BotmuxSession;
  isCurrent: boolean;
  onSelect: (sessionId: string) => void;
}) {
  const tokens = useSecondaryTokens();
  const st = (session.state || session.status || 'active').toLowerCase();
  const isLive = st !== 'closed' && st !== 'offline';

  const handlePress = useCallback(() => {
    onSelect(session.sessionId);
  }, [onSelect, session.sessionId]);

  return (
    <SecondaryRow
      title={session.title || session.sessionId.slice(0, 8)}
      subtitle={session.sessionId.slice(0, 12)}
      trailing={
        <BuzzBadge
          label={displayLabel(st)}
          tone={isLive ? 'success' : 'neutral'}
        />
      }
      trailingIcon={isCurrent ? 'checkmark' : undefined}
      trailingIconColor={isCurrent ? tokens.primaryFill : undefined}
      showChevron={false}
      selected={isCurrent}
      onPress={handlePress}
    />
  );
});

const SessionSwitcherSheet = memo(function SessionSwitcherSheet({
  sessions,
  currentSessionId,
  onClose,
  onSelect,
}: {
  sessions: readonly BotmuxSession[];
  currentSessionId: string;
  onClose: () => void;
  onSelect: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sheetScroll = useSheetScrollOffset();

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t(
        'agents:terminal.closeSwitcher',
        'Close session switcher',
      )}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      sheetStyle={styles.switcherSheet}
      header={
        <SecondarySheetHeader
          title={t('agents:terminal.switchSessionTitle', {
            defaultValue: 'Switch session · {count}',
            count: sessions.length,
          })}
          onClose={onClose}
        />
      }
    >
      <ScrollView
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.sheetBody}
      >
        <SecondarySection inSheet>
          {sessions.map((s) => (
            <SessionSwitchRow
              key={s.sessionId}
              session={s}
              isCurrent={s.sessionId === currentSessionId}
              onSelect={onSelect}
            />
          ))}
        </SecondarySection>
      </ScrollView>
    </BuzzBottomSheet>
  );
});

/* ── Screen Root ──────────────────────────────────────────────────────────── */

const TerminalScreen = memo(function TerminalScreen() {
  const { sessionId: rawSid, agentId: rawAgentId } = useLocalSearchParams<{
    sessionId: string;
    agentId?: string;
  }>();
  const initialSessionId = Array.isArray(rawSid) ? rawSid[0] : rawSid || '';
  const initialAgentId = Array.isArray(rawAgentId) ? rawAgentId[0] : rawAgentId;

  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const tokens = useSecondaryTokens();
  const { client, refreshBootstrap } = useBubaiActions();

  const [sessionId, setSessionId] = useState(initialSessionId);
  const [terminalUrl, setTerminalUrl] = useState<string | null>(null);
  const [linkLoaded, setLinkLoaded] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [historyText, setHistoryText] = useState<string | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [busyOp, setBusyOp] = useState<SessionOp | null>(null);
  const [webError, setWebError] = useState<string | null>(null);

  const webViewRef = useRef<{
    injectJavaScript?: (script: string) => void;
  } | null>(null);
  const historyReqSeq = useRef(0);
  const lastTouchKeyAt = useRef(0);

  const activeSession = useBubaiSelector(
    useCallback(
      (state) => state.sessions.find((s) => s.sessionId === sessionId),
      [sessionId],
    ),
  );
  const resolvedAgentId = activeSession?.larkAppId || initialAgentId;

  const agent = useBubaiSelector(
    useCallback(
      (state) => {
        if (!resolvedAgentId) return undefined;
        const candidate = state.participantMap.get(resolvedAgentId);
        return candidate && candidate.role === 'agent' ? candidate : undefined;
      },
      [resolvedAgentId],
    ),
  );

  const siblingSessions = useBubaiSelector(
    useCallback(
      (state) => {
        if (resolvedAgentId) {
          const matches = state.sessions.filter(
            (s) => s.larkAppId === resolvedAgentId,
          );
          return matches.length ? matches : EMPTY_SESSIONS_LIST;
        }
        const current = state.sessions.find((s) => s.sessionId === sessionId);
        return current ? [current] : EMPTY_SESSIONS_LIST;
      },
      [resolvedAgentId, sessionId],
    ),
    shallowEqual,
  );

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (actionsOpen) {
        setActionsOpen(false);
        return true;
      }
      if (switcherOpen) {
        setSwitcherOpen(false);
        return true;
      }
      if (showHistory) {
        setShowHistory(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [actionsOpen, showHistory, switcherOpen]);

  useEffect(() => {
    if (!client || !sessionId) return;
    let active = true;
    setLinkLoaded(false);
    setTerminalUrl(null);
    setWebError(null);
    void client
      .getTerminalWriteLink(sessionId)
      .then((res) => {
        if (active) setTerminalUrl(res.url || null);
      })
      .catch(() => {
        if (active) setTerminalUrl(null);
      })
      .finally(() => {
        if (active) setLinkLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [client, sessionId]);

  const handleToggleHistory = useCallback(() => {
    if (showHistory) {
      setShowHistory(false);
      return;
    }
    setShowHistory(true);
    if (!client) return;
    const seq = ++historyReqSeq.current;
    setHistoryText(
      t('agents:terminal.loadingHistory', 'Loading session history…'),
    );
    void client
      .getSessionHistory(sessionId)
      .then((data) => {
        if (historyReqSeq.current !== seq) return;
        const serialized =
          typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        setHistoryText(serialized);
      })
      .catch((err) => {
        if (historyReqSeq.current !== seq) return;
        setHistoryText(
          err instanceof Error
            ? err.message
            : t(
                'agents:terminal.loadHistoryFailed',
                'Unable to load history logs',
              ),
        );
      });
  }, [client, sessionId, showHistory, t]);

  const runSessionOp = useCallback(
    (op: SessionOp) => {
      if (!client) return;
      setBusyOp(op);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      void client
        .sessionAction(sessionId, op)
        .then(() => {
          void refreshBootstrap();
        })
        .finally(() => {
          setBusyOp(null);
        });
    },
    [client, refreshBootstrap, sessionId],
  );

  const sendTouchKey = useCallback((spec: TouchKeySpec) => {
    const now = Date.now();
    if (now - lastTouchKeyAt.current < TOUCH_KEY_THROTTLE_MS) return;
    lastTouchKeyAt.current = now;
    void Haptics.selectionAsync().catch(() => {});
    const js = `
      (function() {
        var el = document.activeElement || document.querySelector('textarea, canvas, body');
        if (!el) return;
        var ev = new KeyboardEvent('keydown', {
          key: ${JSON.stringify(spec.key)},
          code: ${JSON.stringify(spec.code)},
          ctrlKey: ${Boolean(spec.ctrl)},
          bubbles: true,
          cancelable: true
        });
        el.dispatchEvent(ev);
      })();
      true;
    `;
    webViewRef.current?.injectJavaScript?.(js);
  }, []);

  const sessionState = (
    activeSession?.state ||
    activeSession?.status ||
    'active'
  ).toLowerCase();
  const isClosed = sessionState === 'closed';
  const isLive = !isClosed && sessionState !== 'offline';
  const sessionTitle = activeSession?.title || sessionId.slice(0, 8);

  const handleClearWebError = useCallback(() => setWebError(null), []);
  const handleSelectSession = useCallback((nextSessionId: string) => {
    void Haptics.selectionAsync().catch(() => {});
    setSessionId(nextSessionId);
    setShowHistory(false);
    setSwitcherOpen(false);
  }, []);
  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);
  const handleOpenAgent = useCallback(() => {
    if (!agent) return;
    router.push(`/agent/${encodeURIComponent(agent.id)}`);
  }, [agent, router]);
  const handleOpenSwitcher = useCallback(() => {
    if (siblingSessions.length > 1) setSwitcherOpen(true);
  }, [siblingSessions.length]);
  const handleCloseSwitcher = useCallback(() => setSwitcherOpen(false), []);
  const handleOpenActions = useCallback(() => setActionsOpen(true), []);
  const handleCloseActions = useCallback(() => setActionsOpen(false), []);
  const handleRestart = useCallback(() => runSessionOp('restart'), [runSessionOp]);
  const handleToggleSessionState = useCallback(
    () => runSessionOp(isClosed ? 'resume' : 'close'),
    [isClosed, runSessionOp],
  );
  const handleOpenInBrowser = useCallback(() => {
    if (terminalUrl) void Linking.openURL(terminalUrl);
  }, [terminalUrl]);

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      frameBorder: { borderColor: tokens.cardBorder },
      statusDot: {
        backgroundColor: isLive ? tokens.statusOnline : tokens.inkSecondary,
      },
      openBrowserBtn: { backgroundColor: tokens.primaryFill },
      openBrowserText: { color: tokens.primaryInk },
    }),
    [
      isLive,
      tokens.cardBorder,
      tokens.inkSecondary,
      tokens.pageBg,
      tokens.primaryFill,
      tokens.primaryInk,
      tokens.statusOnline,
    ],
  );

  const busyLabel = useMemo(() => {
    if (busyOp === 'restart') {
      return t('agents:terminal.restarting', 'Restarting…');
    }
    if (busyOp === 'close') {
      return t('agents:terminal.stopping', 'Stopping…');
    }
    if (busyOp === 'resume') {
      return t('agents:terminal.resuming', 'Resuming…');
    }
    return null;
  }, [busyOp, t]);

  return (
    <SafeAreaView style={[styles.root, dynamicStyles.root]} edges={['top']}>
      <Stack.Screen options={{ headerShown: false }} />

      <SecondaryHeader
        variant="back"
        onLeftPress={handleBack}
        showBorder
        actionIcon="ellipsis-horizontal"
        actionLabel={t('agents:terminal.actionsTitle', 'Terminal actions')}
        onAction={handleOpenActions}
        titleSlot={
          <TerminalTitleSlot
            sessionTitle={sessionTitle}
            agentName={agent?.name}
            isLive={isLive}
            canSwitch={siblingSessions.length > 1}
            expanded={switcherOpen}
            onPress={handleOpenSwitcher}
          />
        }
      />

      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {/* Framed Dark Terminal Stage */}
        <View style={styles.stage}>
          <View style={[styles.frame, dynamicStyles.frameBorder]}>
            <View style={styles.viewport}>
              {showHistory ? (
                <TerminalHistoryView historyText={historyText} />
              ) : !linkLoaded ? (
                <View style={styles.placeholder}>
                  <ActivityIndicator color="#9ca3af" />
                  <Text style={styles.placeholderText}>
                    {t(
                      'agents:terminal.connectingProxy',
                      'Connecting to terminal proxy…',
                    )}
                  </Text>
                </View>
              ) : terminalUrl && NativeWebView ? (
                <TerminalWebViewStage
                  webViewRef={webViewRef}
                  terminalUrl={terminalUrl}
                  webError={webError}
                  onWebError={setWebError}
                  onClearWebError={handleClearWebError}
                />
              ) : (
                <View style={styles.placeholder}>
                  <Ionicons name="terminal-outline" size={28} color="#9ca3af" />
                  <Text style={styles.placeholderText}>
                    {terminalUrl
                      ? t(
                          'agents:terminal.embeddedUnsupported',
                          'Embedded terminal is not supported in this build. Open it in your browser instead.',
                        )
                      : t(
                          'agents:terminal.unavailable',
                          'Terminal is unavailable for this session.',
                        )}
                  </Text>
                  {Boolean(terminalUrl) && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={handleOpenInBrowser}
                      style={[styles.openBrowserBtn, dynamicStyles.openBrowserBtn]}
                    >
                      <Text
                        style={[
                          buzzTypography.label,
                          dynamicStyles.openBrowserText,
                        ]}
                      >
                        {t(
                          'agents:terminal.openTerminalInBrowser',
                          'Open terminal in browser',
                        )}
                      </Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>

            {/* Status Footer */}
            <View accessibilityLiveRegion="polite" style={styles.statusBar}>
              <View style={styles.statusLeft}>
                <View
                  style={[
                    styles.dot,
                    dynamicStyles.statusDot,
                    !isLive && styles.dotMuted,
                  ]}
                />
                <Text style={styles.statusText}>
                  {busyLabel ?? displayLabel(sessionState)}
                </Text>
                {Boolean(activeSession?.workingDir) && (
                  <Text style={styles.dirText} numberOfLines={1}>
                    {activeSession?.workingDir}
                  </Text>
                )}
              </View>
              <Text style={styles.sidText}>{sessionId.slice(0, 8)}</Text>
            </View>
          </View>
        </View>

        <TerminalShortcutBar
          bottomInset={insets.bottom}
          onSendTouchKey={sendTouchKey}
        />
      </KeyboardAvoidingView>

      {actionsOpen && (
        <TerminalActionsSheet
          showHistory={showHistory}
          isClosed={isClosed}
          busy={busyOp !== null}
          hasAgent={Boolean(agent)}
          hasTerminalUrl={Boolean(terminalUrl)}
          onClose={handleCloseActions}
          onToggleHistory={handleToggleHistory}
          onRestart={handleRestart}
          onToggleSessionState={handleToggleSessionState}
          onOpenAgent={handleOpenAgent}
          onOpenInBrowser={handleOpenInBrowser}
        />
      )}

      {switcherOpen && (
        <SessionSwitcherSheet
          sessions={siblingSessions}
          currentSessionId={sessionId}
          onClose={handleCloseSwitcher}
          onSelect={handleSelectSession}
        />
      )}
    </SafeAreaView>
  );
});

export default TerminalScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  titleSlot: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: buzzRadii.xs,
    gap: 1,
  },
  titleMainRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  titleText: {
    flexShrink: 1,
  },
  titleSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  subText: {
    flexShrink: 1,
  },
  stage: {
    flex: 1,
    padding: 10,
  },
  frame: {
    flex: 1,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: '#0D1016',
    overflow: 'hidden',
  },
  viewport: {
    flex: 1,
  },
  darkCanvas: {
    flex: 1,
    backgroundColor: '#0D1016',
  },
  errorOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#0D1016',
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: buzzGrid.sm,
    gap: 10,
  },
  placeholderText: {
    color: 'rgba(255,255,255,0.68)',
    fontSize: 13,
    textAlign: 'center',
  },
  openBrowserBtn: {
    minHeight: 44,
    paddingHorizontal: 18,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 6,
  },
  historyContent: {
    padding: 14,
  },
  historyText: {
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    fontSize: 11.5,
    lineHeight: 17,
    color: 'rgba(240,244,248,0.9)',
  },
  truncatedNotice: {
    fontSize: 11,
    color: 'rgba(245,158,11,0.9)',
    marginBottom: 8,
  },
  statusBar: {
    minHeight: 28,
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: buzzGrid.xxs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.08)',
    backgroundColor: 'rgba(255,255,255,0.03)',
  },
  statusLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  dotMuted: {
    opacity: 0.55,
  },
  statusText: {
    color: 'rgba(255,255,255,0.82)',
    fontSize: 11,
    fontWeight: '600',
  },
  dirText: {
    color: 'rgba(255,255,255,0.72)',
    fontSize: 11,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    flex: 1,
  },
  sidText: {
    color: 'rgba(255,255,255,0.68)',
    fontSize: 11,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    fontVariant: ['tabular-nums'],
  },
  shortcutBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
  shortcutScroll: {
    paddingHorizontal: buzzGrid.twelve,
    gap: buzzGrid.xxs,
  },
  keyBtn: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyLabel: {
    fontWeight: '600',
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
  },
  sheetBody: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.xs,
  },
  switcherSheet: {
    maxHeight: '72%',
  },
});
