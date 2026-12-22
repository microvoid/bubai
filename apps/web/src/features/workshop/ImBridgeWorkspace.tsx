import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime, formatRelativeTime, formatTime } from '@bubai/i18n';
import type { BridgeChatTitleLabels, MessagePreviewLabels } from '@bubx/bot-adapters/workshop';
import {
  ArrowLeftIcon,
  ArrowsClockwiseIcon,
  ChatsCircleIcon,
  CheckIcon,
  CircleNotchIcon,
  CopyIcon,
  SlidersHorizontalIcon,
  XIcon,
} from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import { LoadingRegion } from '../../design-system/ui/LoadingRegion';
import { SearchField } from '../../design-system/ui/SearchField';
import { Select } from '../../design-system/ui/Select';
import { Switch } from '../../design-system/ui/Switch';
import { Tabs } from '../../design-system/ui/Tabs';
import { Textarea } from '../../design-system/ui/Textarea';
import { writeClipboardText } from '../../shared/clipboard';
import { calendarDay, toUnixSeconds } from '../../shared/datetime';
import { useLocale } from '../../shared/i18n';
import { formatReplyPreview } from '../messages/BuzzChannelTimeline';
import { BuzzMessageRow } from '../messages/BuzzMessageRow';
import { JumpToLatestButton } from '../messages/JumpToLatestButton';
import { continuesMessageGroup } from '../messages/message-grouping';
import messageStyles from '../messages/Messages.module.css';
import type { UploadedAttachment } from '../messages/ProseMirrorComposer';
import type { ChatMessage, Participant } from '../messages/types';
import { getWorkshopKindAdapter } from './adapters';
import {
  adaptBridgeMessageForRow,
  BRIDGE_CONTEXT_HISTORY_MAX,
  BRIDGE_CONTEXT_HISTORY_MIN,
  BRIDGE_SYSTEM_PROMPT_MAX_CHARS,
  buildBindingPolicyPatch,
  buildBridgeBotSelectOptions,
  countAdvancedFormOverrides,
  countAdvancedPolicyOverrides,
  countBindingPolicyOverrides,
  createPolicyFormState,
  createResetPolicyFormState,
  filterBridgeBindings,
  hasRunningTurnInMessages,
  INHERIT_SENTINEL,
  isPolicyFormDirty,
  normalizeContextHistoryInput,
  resolveBridgeChatDisplayTitle,
  resolveBridgeInstallationDefaults,
  resolveBridgeMessageDisplay,
  resolveBridgePreviewText,
  resolveCustomChatBotId,
  resolveEffectiveBindingPolicy,
  resolveEffectiveBotDisplay,
  resolveNextBindingId,
  shouldAutoOpenPolicyPanel,
  type BridgeBindingStatusFilter,
  type BridgePolicyFormState,
  type BridgeUnavailableBotStatus,
} from './bridge-workspace-helpers';
import type {
  BridgeReplyMode,
  BridgeReplyTarget,
  BridgeThreadIsolation,
  BridgeTriggerMode,
  WorkshopBridgeBinding,
  WorkshopBridgeMessage,
  WorkshopInstallation,
  WorkshopPluginManifest,
} from './types';
import {
  fetchWorkshopBindingMessages,
  fetchWorkshopBindings,
  syncWorkshopBridgeChats,
  updateWorkshopBinding,
} from './workshop-api';
import { WorkshopConfigPanel } from './WorkshopConfigPanel';
import { WorkshopPluginGlyph } from './WorkshopPluginGlyph';
import styles from './ImBridgeWorkspace.module.css';

type BridgeWorkspaceTab = 'chats' | 'config' | 'diagnostics';

interface ThreadRepliesState {
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
  messages: WorkshopBridgeMessage[];
  hasMore: boolean;
  loaded: boolean;
}

const POLL_ACTIVE_MS = 4_000;
const POLL_IDLE_MS = 15_000;
const BOTTOM_THRESHOLD_PX = 80;

function formatCompactActivityTime(
  locale: string,
  iso: string | null | undefined,
): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const now = new Date();
  const isSameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();
  if (isSameDay) {
    return formatTime(locale, parsed);
  }
  const diffMs = Math.abs(now.getTime() - parsed.getTime());
  if (diffMs < 7 * 86_400_000) {
    return formatRelativeTime(locale, parsed, { style: 'short' });
  }
  return formatDateTime(locale, parsed, { month: 'short', day: 'numeric' });
}

function mergeLatestPage(
  existing: readonly WorkshopBridgeMessage[],
  latest: readonly WorkshopBridgeMessage[],
): WorkshopBridgeMessage[] {
  if (existing.length === 0) return [...latest];
  if (latest.length === 0) return [];
  const latestById = new Map(latest.map((m) => [m.id, m]));
  const oldestLatestTime = latest[0]!.createdAt;
  const preservedOlder = existing.filter(
    (m) => !latestById.has(m.id) && m.createdAt < oldestLatestTime,
  );
  return [...preservedOlder, ...latest];
}

export interface ImBridgeWorkspaceProps {
  serverHttp: string;
  plugin: WorkshopPluginManifest;
  installation: WorkshopInstallation;
  pluginInstallations: readonly WorkshopInstallation[];
  agents: readonly Participant[];
  participants?: readonly Participant[];
  currentUserId?: string;
  workingChannelIds?: ReadonlySet<string>;
  onTryAgent?: (agent: Participant, draftPrompt?: string) => void;
  onOpenMedia?: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
  onOpenTerminal?: (sessionId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onSelectInstallation: (installationId: string) => void;
  onInstallAnother: () => void;
  onBack: () => void;
  onChanged: (nextInstallation: WorkshopInstallation | null) => void;
}

export function ImBridgeWorkspace({
  serverHttp,
  plugin,
  installation,
  pluginInstallations,
  agents,
  participants,
  currentUserId = '',
  workingChannelIds,
  onTryAgent,
  onOpenMedia,
  onOpenTerminal,
  onOpenAgentProfile,
  onSelectInstallation,
  onInstallAnother,
  onBack,
  onChanged,
}: ImBridgeWorkspaceProps) {
  const { t } = useTranslation(['agents', 'chat', 'common']);
  const { locale } = useLocale();

  const [activeTab, setActiveTab] = useState<BridgeWorkspaceTab>('chats');
  const [bindings, setBindings] = useState<WorkshopBridgeBinding[]>([]);
  const [loadingBindings, setLoadingBindings] = useState(true);
  const [bindingsError, setBindingsError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<BridgeBindingStatusFilter>('all');
  const [selectedBindingId, setSelectedBindingId] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list');

  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{
    tone: 'neutral' | 'success' | 'error';
    text: string;
  } | null>(null);

  const [policyOpen, setPolicyOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [policyForm, setPolicyForm] = useState<BridgePolicyFormState>(
    createResetPolicyFormState,
  );
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyFeedback, setPolicyFeedback] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);

  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [isolating, setIsolating] = useState(false);
  const [resettingBot, setResettingBot] = useState(false);
  const [detailNotice, setDetailNotice] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);
  const [copiedChatId, setCopiedChatId] = useState(false);

  const [messages, setMessages] = useState<WorkshopBridgeMessage[]>([]);
  const [messagesHasMore, setMessagesHasMore] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [jumpVisible, setJumpVisible] = useState(false);

  const [activeThreadRootId, setActiveThreadRootId] = useState<string | null>(null);
  const [threadStates, setThreadStates] = useState<Record<string, ThreadRepliesState>>({});
  const [threadHighlightId, setThreadHighlightId] = useState<string | null>(null);

  const bindingsReqRef = useRef(0);
  const messagesReqRef = useRef(0);
  const lastSelectedIdRef = useRef<string | null>(null);
  const lastSelectedSigRef = useRef<string>('');
  const copyChatIdTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const chatRowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const feedScrollerRef = useRef<HTMLElement | null>(null);
  const threadScrollerRef = useRef<HTMLElement | null>(null);
  const followBottomRef = useRef(true);
  const initialFeedScrolledRef = useRef<string | null>(null);
  const initialThreadScrolledRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (copyChatIdTimerRef.current !== null) {
        window.clearTimeout(copyChatIdTimerRef.current);
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    },
    [],
  );

  const adapter = useMemo(() => getWorkshopKindAdapter(plugin.kind), [plugin.kind]);
  const resolvedStatus = useMemo(
    () => adapter.resolveStatus(installation, plugin, agents),
    [adapter, installation, plugin, agents],
  );
  const defaults = useMemo(
    () => resolveBridgeInstallationDefaults(installation),
    [installation],
  );

  const previewLabels = useMemo<MessagePreviewLabels>(
    () => ({
      forwarded: t('agents:workshop.bridge.preview.forwarded', 'Forwarded'),
      forwardedMessages: t(
        'agents:workshop.bridge.preview.forwardedMessages',
        'Forwarded messages',
      ),
      forwardedCount: (count: number) =>
        t('agents:workshop.bridge.preview.forwardedCount', {
          count,
          defaultValue: `Forwarded ${count} messages`,
        }),
      attachment: t('agents:workshop.bridge.preview.attachment', '[Attachment]'),
      image: t('agents:workshop.bridge.preview.image', '[Image]'),
      video: t('agents:workshop.bridge.preview.video', '[Video]'),
      audio: t('agents:workshop.bridge.preview.audio', '[Audio]'),
      code: t('agents:workshop.bridge.preview.code', '[Code]'),
    }),
    [t],
  );

  const titleLabels = useMemo<BridgeChatTitleLabels>(
    () => ({
      dm: t('agents:workshop.bridge.chatTypes.dm', 'DM'),
      group: t('agents:workshop.bridge.chatTypes.group', 'Group'),
      topicGroup: t('agents:workshop.bridge.chatTypes.topic_group', 'Topic group'),
      previewLabels,
    }),
    [previewLabels, t],
  );

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bindings) {
      if (b.effectiveBotId && b.effectiveBotName?.trim()) {
        map.set(b.effectiveBotId, b.effectiveBotName.trim());
      }
    }
    for (const a of agents) {
      map.set(a.id, a.name);
    }
    return map;
  }, [agents, bindings]);

  const participantMap = useMemo(() => {
    const map = new Map<string, Participant>();
    for (const p of participants ?? []) {
      map.set(p.id, p);
    }
    for (const a of agents) {
      map.set(a.id, a);
    }
    return map;
  }, [agents, participants]);

  const loadBindings = useCallback(
    async (silent = false) => {
      const reqId = ++bindingsReqRef.current;
      if (!silent) {
        setLoadingBindings(true);
        setBindingsError(null);
      }
      try {
        const list = await fetchWorkshopBindings(serverHttp, installation.id);
        if (reqId !== bindingsReqRef.current) return;
        setBindings(list);
        setSelectedBindingId((prev) => {
          if (prev && list.some((b) => b.id === prev)) return prev;
          return list[0]?.id ?? null;
        });
      } catch (err) {
        if (reqId !== bindingsReqRef.current) return;
        if (!silent) {
          setBindingsError(
            t('agents:workshop.bridge.loadBindingsFailed', {
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      } finally {
        if (reqId === bindingsReqRef.current && !silent) {
          setLoadingBindings(false);
        }
      }
    },
    [installation.id, serverHttp, t],
  );

  // Reset per-installation state when switching installation
  useEffect(() => {
    setSelectedBindingId(null);
    lastSelectedIdRef.current = null;
    lastSelectedSigRef.current = '';
    initialFeedScrolledRef.current = null;
    initialThreadScrolledRef.current = null;
    setMobileView('list');
    setSearchQuery('');
    setStatusFilter('all');
    setPolicyOpen(false);
    setAdvancedOpen(false);
    setActiveThreadRootId(null);
    setSyncNotice(null);
    setDetailNotice(null);
    setPolicyFeedback(null);
    setMessages([]);
    setMessagesHasMore(false);
    setJumpVisible(false);
    setThreadStates({});
    void loadBindings(false);
  }, [installation.id, loadBindings]);

  // Refresh bindings silently when installation defaults update (e.g. after editing Config tab)
  const installationUpdatedAt = installation.updatedAt;
  const prevInstUpdatedRef = useRef<string>(installationUpdatedAt);
  useEffect(() => {
    if (prevInstUpdatedRef.current === installationUpdatedAt) return;
    prevInstUpdatedRef.current = installationUpdatedAt;
    void loadBindings(true);
  }, [installationUpdatedAt, loadBindings]);

  const selectedBinding = useMemo(
    () => bindings.find((b) => b.id === selectedBindingId) ?? null,
    [bindings, selectedBindingId],
  );

  const selectedChatDisplayName = useMemo(
    () =>
      selectedBinding
        ? resolveBridgeChatDisplayTitle(selectedBinding, titleLabels)
        : '',
    [selectedBinding, titleLabels],
  );

  const loadMessages = useCallback(
    async (bindingId: string, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      const reqId = ++messagesReqRef.current;
      if (!silent) {
        setLoadingMessages(true);
        setMessagesError(null);
      }
      try {
        const res = await fetchWorkshopBindingMessages(
          serverHttp,
          installation.id,
          bindingId,
          { limit: 50 },
        );
        if (reqId !== messagesReqRef.current) return;
        const incoming = res.messages ?? [];
        setMessages((prev) => (silent ? mergeLatestPage(prev, incoming) : incoming));
        if (!silent) {
          setMessagesHasMore(Boolean(res.hasMore));
        } else {
          setMessagesHasMore((prev) => prev || Boolean(res.hasMore));
        }
      } catch (err) {
        if (reqId !== messagesReqRef.current) return;
        if (!silent) {
          setMessagesError(
            t('agents:workshop.bridge.messages.loadFailed', {
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      } finally {
        if (reqId === messagesReqRef.current && !silent) {
          setLoadingMessages(false);
        }
      }
    },
    [installation.id, serverHttp, t],
  );

  const loadOlderMessages = useCallback(async () => {
    if (!selectedBinding || loadingOlderMessages || !messagesHasMore || messages.length === 0) {
      return;
    }
    const oldestId = messages[0]?.id;
    if (!oldestId) return;
    const scroller = feedScrollerRef.current;
    const prevScrollHeight = scroller?.scrollHeight ?? 0;
    const prevScrollTop = scroller?.scrollTop ?? 0;

    setLoadingOlderMessages(true);
    try {
      const res = await fetchWorkshopBindingMessages(
        serverHttp,
        installation.id,
        selectedBinding.id,
        { limit: 50, before: oldestId },
      );
      const older = res.messages ?? [];
      setMessagesHasMore(Boolean(res.hasMore));
      if (older.length > 0) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const uniqueOlder = older.filter((m) => !seen.has(m.id));
          return [...uniqueOlder, ...prev];
        });
        window.requestAnimationFrame(() => {
          const el = feedScrollerRef.current;
          if (!el) return;
          const delta = el.scrollHeight - prevScrollHeight;
          el.scrollTop = prevScrollTop + delta;
        });
      }
    } catch (err) {
      setDetailNotice({
        tone: 'error',
        text: t('agents:workshop.bridge.messages.loadFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [installation.id, loadingOlderMessages, messages, messagesHasMore, selectedBinding, serverHttp, t]);

  const loadThreadReplies = useCallback(
    async (bindingId: string, rootMessageId: string, opts?: { silent?: boolean; before?: string }) => {
      const silent = Boolean(opts?.silent);
      const isOlder = Boolean(opts?.before);
      setThreadStates((prev) => {
        const cur = prev[rootMessageId];
        return {
          ...prev,
          [rootMessageId]: {
            loading: !silent && !isOlder,
            loadingOlder: isOlder,
            error: silent ? (cur?.error ?? null) : null,
            messages: cur?.messages ?? [],
            hasMore: cur?.hasMore ?? false,
            loaded: cur?.loaded ?? false,
          },
        };
      });
      try {
        const res = await fetchWorkshopBindingMessages(
          serverHttp,
          installation.id,
          bindingId,
          { limit: 50, threadId: rootMessageId, ...(opts?.before ? { before: opts.before } : {}) },
        );
        const incoming = res.messages ?? [];
        setThreadStates((prev) => {
          const cur = prev[rootMessageId];
          let nextMsgs: WorkshopBridgeMessage[];
          if (isOlder && cur) {
            const seen = new Set(cur.messages.map((m) => m.id));
            nextMsgs = [...incoming.filter((m) => !seen.has(m.id)), ...cur.messages];
          } else if (silent && cur) {
            nextMsgs = mergeLatestPage(cur.messages, incoming);
          } else {
            nextMsgs = incoming;
          }
          return {
            ...prev,
            [rootMessageId]: {
              loading: false,
              loadingOlder: false,
              error: null,
              messages: nextMsgs,
              hasMore: isOlder ? Boolean(res.hasMore) : (silent ? (cur?.hasMore ?? false) || Boolean(res.hasMore) : Boolean(res.hasMore)),
              loaded: true,
            },
          };
        });
      } catch (err) {
        if (silent) return;
        setThreadStates((prev) => ({
          ...prev,
          [rootMessageId]: {
            loading: false,
            loadingOlder: false,
            error: t('agents:workshop.bridge.messages.loadRepliesFailed', {
              reason: err instanceof Error ? err.message : String(err),
            }),
            messages: prev[rootMessageId]?.messages ?? [],
            hasMore: prev[rootMessageId]?.hasMore ?? false,
            loaded: prev[rootMessageId]?.loaded ?? false,
          },
        }));
      }
    },
    [installation.id, serverHttp, t],
  );

  useEffect(() => {
    const nextId = selectedBinding?.id ?? null;
    if (lastSelectedIdRef.current === nextId) return;
    lastSelectedIdRef.current = nextId;
    initialFeedScrolledRef.current = null;
    initialThreadScrolledRef.current = null;
    followBottomRef.current = true;
    setJumpVisible(false);

    setDetailNotice(null);
    setPolicyFeedback(null);
    setActiveThreadRootId(null);
    setThreadStates({});
    setThreadHighlightId(null);
    if (copyChatIdTimerRef.current !== null) {
      window.clearTimeout(copyChatIdTimerRef.current);
      copyChatIdTimerRef.current = null;
    }
    setCopiedChatId(false);

    if (!selectedBinding) {
      setMessages([]);
      setMessagesHasMore(false);
      setMessagesError(null);
      setPolicyOpen(false);
      setAdvancedOpen(false);
      setPolicyForm(createResetPolicyFormState());
      lastSelectedSigRef.current = '';
      return;
    }

    lastSelectedSigRef.current = `${selectedBinding.id}:${selectedBinding.messageCount}:${selectedBinding.lastActivityAt ?? ''}:${selectedBinding.activeTurnCount ?? 0}`;
    setPolicyForm(createPolicyFormState(selectedBinding));
    setPolicyOpen(shouldAutoOpenPolicyPanel(selectedBinding));
    setAdvancedOpen(countAdvancedPolicyOverrides(selectedBinding) > 0);
    void loadMessages(selectedBinding.id);
  }, [selectedBinding, loadMessages]);

  // Auto-scroll to bottom when opening a chat, and keep pinned when user stays at bottom
  useEffect(() => {
    const el = feedScrollerRef.current;
    if (!el || !selectedBinding || loadingMessages || messages.length === 0) return;
    const isInitial = initialFeedScrolledRef.current !== selectedBinding.id;
    if (!isInitial && !followBottomRef.current) return;

    const frame = window.requestAnimationFrame(() => {
      const current = feedScrollerRef.current;
      if (!current) return;
      current.scrollTop = current.scrollHeight;
      initialFeedScrolledRef.current = selectedBinding.id;
      followBottomRef.current = true;
      setJumpVisible(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [loadingMessages, messages, selectedBinding]);

  const activeThreadState = activeThreadRootId ? threadStates[activeThreadRootId] : undefined;
  const activeThreadRoot = useMemo(
    () => (activeThreadRootId ? messages.find((m) => m.id === activeThreadRootId) ?? null : null),
    [activeThreadRootId, messages],
  );

  // Scroll thread panel to bottom or highlighted reply when opened
  useEffect(() => {
    if (!activeThreadRootId || !activeThreadState?.loaded) return;
    const el = threadScrollerRef.current;
    if (!el) return;
    if (threadHighlightId) {
      const frame = window.requestAnimationFrame(() => {
        const row = threadScrollerRef.current?.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(threadHighlightId)}"]`,
        );
        if (row) {
          row.scrollIntoView({ block: 'center' });
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (initialThreadScrolledRef.current === activeThreadRootId) return;
    const frame = window.requestAnimationFrame(() => {
      const current = threadScrollerRef.current;
      if (!current) return;
      current.scrollTop = current.scrollHeight;
      initialThreadScrolledRef.current = activeThreadRootId;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeThreadRootId, activeThreadState?.loaded, activeThreadState?.messages.length, threadHighlightId]);

  const selectedHasRunningTurn = useMemo(() => {
    if (hasRunningTurnInMessages(messages)) return true;
    if (activeThreadState && hasRunningTurnInMessages(activeThreadState.messages)) return true;
    return false;
  }, [activeThreadState, messages]);

  const anyBindingWorking = useMemo(() => {
    if (selectedHasRunningTurn) return true;
    return bindings.some(
      (b) =>
        (b.activeTurnCount ?? 0) > 0 ||
        (!b.isIsolated && Boolean(workingChannelIds?.has(b.bubChannelId))),
    );
  }, [bindings, selectedHasRunningTurn, workingChannelIds]);

  // Silent live refresh when the selected binding changes activity or while running turns exist
  useEffect(() => {
    if (!selectedBinding) return;
    const nextSig = `${selectedBinding.id}:${selectedBinding.messageCount}:${selectedBinding.lastActivityAt ?? ''}:${selectedBinding.activeTurnCount ?? 0}`;
    if (lastSelectedSigRef.current && lastSelectedSigRef.current !== nextSig) {
      lastSelectedSigRef.current = nextSig;
      void loadMessages(selectedBinding.id, { silent: true });
      if (activeThreadRootId) {
        void loadThreadReplies(selectedBinding.id, activeThreadRootId, { silent: true });
      }
    } else {
      lastSelectedSigRef.current = nextSig;
    }
  }, [activeThreadRootId, loadMessages, loadThreadReplies, selectedBinding]);

  useEffect(() => {
    if (activeTab !== 'chats') return;
    const intervalMs = anyBindingWorking ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void loadBindings(true);
      if (
        selectedBinding &&
        ((selectedBinding.activeTurnCount ?? 0) > 0 || selectedHasRunningTurn)
      ) {
        void loadMessages(selectedBinding.id, { silent: true });
        if (activeThreadRootId) {
          void loadThreadReplies(selectedBinding.id, activeThreadRootId, { silent: true });
        }
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    activeTab,
    activeThreadRootId,
    anyBindingWorking,
    loadBindings,
    loadMessages,
    loadThreadReplies,
    selectedBinding,
    selectedHasRunningTurn,
  ]);

  // Layered Escape: close right panel (Thread or Policy Inspector) first before exiting Workshop.
  useEffect(() => {
    if (activeTab !== 'chats' || (!policyOpen && !activeThreadRootId)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (
        document.querySelector(
          '[role="listbox"], [role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      if (activeThreadRootId) {
        setActiveThreadRootId(null);
        return;
      }
      setPolicyOpen(false);
      document
        .querySelector<HTMLButtonElement>('[data-testid="bridge-chat-policy-toggle"]')
        ?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [activeTab, activeThreadRootId, policyOpen]);

  const showStatusFilter = bindings.length > 6;
  const effectiveStatusFilter: BridgeBindingStatusFilter = showStatusFilter
    ? statusFilter
    : 'all';

  const filteredBindings = useMemo(
    () =>
      filterBridgeBindings(
        bindings,
        searchQuery,
        agentNameById,
        effectiveStatusFilter,
        titleLabels,
      ),
    [bindings, searchQuery, agentNameById, effectiveStatusFilter, titleLabels],
  );

  const upsertBinding = useCallback((updated: WorkshopBridgeBinding) => {
    setBindings((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item)),
    );
  }, []);

  const handleSyncChats = async () => {
    setSyncing(true);
    setSyncNotice(null);
    try {
      const result = await syncWorkshopBridgeChats(serverHttp, installation.id);
      setBindings(result.bindings ?? []);
      setSelectedBindingId((prev) => {
        if (prev && result.bindings.some((b) => b.id === prev)) return prev;
        return result.bindings[0]?.id ?? null;
      });
      if (!result.supported) {
        setSyncNotice({
          tone: 'neutral',
          text: t('agents:workshop.bridge.syncUnsupported'),
        });
      } else {
        setSyncNotice({
          tone: 'success',
          text: t('agents:workshop.bridge.syncSuccess', {
            count: result.syncedCount,
          }),
        });
      }
    } catch (err) {
      setSyncNotice({
        tone: 'error',
        text: t('agents:workshop.bridge.syncFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!selectedBinding || togglingEnabled) return;
    setTogglingEnabled(true);
    setDetailNotice(null);
    try {
      const updated = await updateWorkshopBinding(
        serverHttp,
        installation.id,
        selectedBinding.id,
        { enabled: nextEnabled },
      );
      upsertBinding(updated);
    } catch (err) {
      setDetailNotice({
        tone: 'error',
        text: t('agents:workshop.bridge.policy.toggleFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setTogglingEnabled(false);
    }
  };

  const handleIsolate = async () => {
    if (!selectedBinding || isolating || selectedBinding.isIsolated) return;
    setIsolating(true);
    setDetailNotice(null);
    try {
      const updated = await updateWorkshopBinding(
        serverHttp,
        installation.id,
        selectedBinding.id,
        { syncMode: 'isolated_bridge' },
      );
      upsertBinding(updated);
      setDetailNotice({
        tone: 'success',
        text: t('agents:workshop.bridge.isolatedFeedback'),
      });
      void loadMessages(updated.id);
    } catch (err) {
      setDetailNotice({
        tone: 'error',
        text: t('agents:workshop.bridge.policy.isolateFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setIsolating(false);
    }
  };

  const handleResetBotToDefault = async () => {
    if (!selectedBinding || resettingBot) return;
    setResettingBot(true);
    setDetailNotice(null);
    try {
      const updated = await updateWorkshopBinding(
        serverHttp,
        installation.id,
        selectedBinding.id,
        { botId: null },
      );
      upsertBinding(updated);
      setPolicyForm(createPolicyFormState(updated));
      setDetailNotice({
        tone: 'success',
        text: t('agents:workshop.bridge.botUnavailable.resetSuccess'),
      });
    } catch (err) {
      setDetailNotice({
        tone: 'error',
        text: t('agents:workshop.bridge.botUnavailable.resetFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setResettingBot(false);
    }
  };

  const handleSwitchBot = () => {
    setActiveThreadRootId(null);
    setPolicyOpen(true);
    window.requestAnimationFrame(() => {
      document.getElementById('bridge-policy-bot')?.focus();
    });
  };

  const handleTogglePolicyPanel = () => {
    setPolicyOpen((prev) => {
      const next = !prev;
      if (next) setActiveThreadRootId(null);
      return next;
    });
  };

  const handleOpenThread = useCallback(
    (rootMessageId: string, focusReplyId?: string) => {
      if (!selectedBinding) return;
      setPolicyOpen(false);
      setActiveThreadRootId(rootMessageId);
      initialThreadScrolledRef.current = null;
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (focusReplyId) {
        setThreadHighlightId(focusReplyId);
        highlightTimerRef.current = window.setTimeout(() => {
          setThreadHighlightId(null);
          highlightTimerRef.current = null;
        }, 2200);
      } else {
        setThreadHighlightId(null);
      }
      const existing = threadStates[rootMessageId];
      if (!existing?.loading) {
        void loadThreadReplies(selectedBinding.id, rootMessageId, {
          silent: Boolean(existing?.loaded),
        });
      }
    },
    [loadThreadReplies, selectedBinding, threadStates],
  );

  const handleSavePolicy = async (
    nextForm: BridgePolicyFormState = policyForm,
    feedbackKey: 'savedFeedback' | 'resetFeedback' = 'savedFeedback',
  ) => {
    if (!selectedBinding || savingPolicy) return;
    setSavingPolicy(true);
    setPolicyFeedback(null);
    try {
      const patch = buildBindingPolicyPatch(nextForm);
      const updated = await updateWorkshopBinding(
        serverHttp,
        installation.id,
        selectedBinding.id,
        patch,
      );
      upsertBinding(updated);
      setPolicyForm(createPolicyFormState(updated));
      setPolicyFeedback({
        tone: 'success',
        text: t(`agents:workshop.bridge.policy.${feedbackKey}`),
      });
    } catch (err) {
      setPolicyFeedback({
        tone: 'error',
        text: t('agents:workshop.bridge.policy.saveFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleResetPolicy = async () => {
    if (!selectedBinding || savingPolicy) return;
    const resetForm = createResetPolicyFormState();
    setPolicyForm(resetForm);
    if (countBindingPolicyOverrides(selectedBinding) > 0) {
      await handleSavePolicy(resetForm, 'resetFeedback');
    } else {
      setPolicyFeedback(null);
    }
  };

  const handleCopyChatId = (chatId: string) => {
    void writeClipboardText(chatId);
    setCopiedChatId(true);
    if (copyChatIdTimerRef.current !== null) {
      window.clearTimeout(copyChatIdTimerRef.current);
    }
    copyChatIdTimerRef.current = window.setTimeout(() => {
      setCopiedChatId(false);
      copyChatIdTimerRef.current = null;
    }, 1500);
  };

  const handleChatRowKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    bindingId: string,
  ) => {
    if (filteredBindings.length === 0) return;
    let targetId: string | null = null;
    if (event.key === 'ArrowDown') {
      targetId = resolveNextBindingId(filteredBindings, bindingId, 'next');
    } else if (event.key === 'ArrowUp') {
      targetId = resolveNextBindingId(filteredBindings, bindingId, 'prev');
    } else if (event.key === 'Home') {
      targetId = filteredBindings[0]?.id ?? null;
    } else if (event.key === 'End') {
      targetId = filteredBindings[filteredBindings.length - 1]?.id ?? null;
    } else {
      return;
    }
    event.preventDefault();
    if (targetId) {
      setSelectedBindingId(targetId);
      chatRowRefs.current.get(targetId)?.focus();
    }
  };

  const triggerModeLabel = (mode: BridgeTriggerMode): string =>
    t(`agents:workshop.bridge.policy.triggerModes.${mode}`);
  const replyModeLabel = (mode: BridgeReplyMode): string =>
    t(`agents:workshop.bridge.policy.replyModes.${mode}`);
  const replyTargetLabel = (target: BridgeReplyTarget): string =>
    t(`agents:workshop.bridge.policy.replyTargets.${target}`);
  const threadIsolationLabel = (mode: BridgeThreadIsolation): string =>
    t(`agents:workshop.bridge.policy.threadIsolations.${mode}`);

  const botStatusLabel = useCallback(
    (status: BridgeUnavailableBotStatus): string => {
      switch (status) {
        case 'offline':
          return t('agents:workshop.bridge.botStatus.offline');
        case 'archived':
          return t('agents:workshop.bridge.botStatus.archived');
        case 'missing':
          return t('agents:workshop.bridge.botStatus.missing');
      }
    },
    [t],
  );

  const formatChatBotStatus = (
    status: BridgeUnavailableBotStatus,
    botName: string | null,
  ): string => {
    if (status === 'missing' && !botName) {
      return t('agents:workshop.bridge.botStatus.unassigned');
    }
    return t('agents:workshop.bridge.botStatus.chatLabel', {
      status: botStatusLabel(status),
      name: botName ?? '',
    });
  };

  const formatUnavailableBannerText = (
    status: BridgeUnavailableBotStatus,
    botName: string | null,
  ): string => {
    if (status === 'archived') {
      return t('agents:workshop.bridge.botUnavailable.archivedBanner', {
        name: botName ?? '',
      });
    }
    if (status === 'offline') {
      return t('agents:workshop.bridge.botUnavailable.offlineBanner', {
        name: botName ?? '',
      });
    }
    if (!botName) {
      return t('agents:workshop.bridge.botUnavailable.unassignedBanner');
    }
    return t('agents:workshop.bridge.botUnavailable.missingBanner', {
      name: botName,
    });
  };

  const botSelectOptions = useMemo(
    () =>
      buildBridgeBotSelectOptions({
        agents,
        defaults,
        bindings,
        selectedBinding,
        currentFormBotId: policyForm.botId,
        labels: {
          inheritOption: (value) =>
            t('agents:workshop.bridge.policy.inheritOption', { value }),
          botUnset: t('agents:workshop.bridge.policy.botUnset'),
          optionWithStatus: (name, status) =>
            t('agents:workshop.bridge.botStatus.optionWithStatus', {
              name,
              status: botStatusLabel(status),
            }),
        },
      }),
    [agents, bindings, botStatusLabel, defaults, policyForm.botId, selectedBinding, t],
  );

  const selectedBotDisplay = useMemo(
    () =>
      selectedBinding
        ? resolveEffectiveBotDisplay(selectedBinding, defaults, participantMap)
        : null,
    [defaults, participantMap, selectedBinding],
  );

  const effectivePolicy = useMemo(
    () =>
      selectedBinding
        ? resolveEffectiveBindingPolicy(selectedBinding, defaults)
        : null,
    [selectedBinding, defaults],
  );

  const selectedOverrideCount = selectedBinding
    ? countBindingPolicyOverrides(selectedBinding)
    : 0;
  const advancedFormOverrideCount = countAdvancedFormOverrides(policyForm);
  const policyDirty = selectedBinding
    ? isPolicyFormDirty(policyForm, selectedBinding)
    : false;
  const canResetPolicy =
    selectedOverrideCount > 0 ||
    JSON.stringify(policyForm) !== JSON.stringify(createResetPolicyFormState());
  const showPolicySave = policyDirty || savingPolicy;
  const showPolicyReset = canResetPolicy;
  const showPolicyFooter =
    showPolicySave || showPolicyReset || Boolean(policyFeedback);
  const policySummaryText = effectivePolicy
    ? [
        triggerModeLabel(effectivePolicy.triggerMode),
        replyModeLabel(effectivePolicy.replyMode),
        ...(selectedOverrideCount > 0
          ? [
              t('agents:workshop.bridge.policy.summaryCustomized', {
                count: selectedOverrideCount,
              }),
            ]
          : []),
      ].join(' · ')
    : '';

  const botOverridden = policyForm.botId !== INHERIT_SENTINEL;
  const triggerOverridden = policyForm.triggerMode !== INHERIT_SENTINEL;
  const replyModeOverridden = policyForm.replyMode !== INHERIT_SENTINEL;
  const replyTargetOverridden = policyForm.replyTarget !== INHERIT_SENTINEL;
  const threadIsolationOverridden = policyForm.threadIsolation !== INHERIT_SENTINEL;
  const reactionsOverridden = policyForm.reactionsEnabled !== INHERIT_SENTINEL;
  const contextLimitOverridden =
    normalizeContextHistoryInput(policyForm.contextHistoryLimit) !== null;
  const systemPromptOverridden = policyForm.systemPromptAppend.trim().length > 0;

  const hasActiveListFilter =
    searchQuery.trim().length > 0 || effectiveStatusFilter !== 'all';

  const fallbackHumanName = t('agents:workshop.bridge.messages.unknownHuman');

  const adaptedTimeline = useMemo(() => {
    return messages.map((raw) => {
      const replyCount = raw.replyCount ?? raw.threadReplyCount ?? 0;
      const adapted = adaptBridgeMessageForRow(
        { ...raw, replyCount },
        agentNameById,
        participantMap,
        fallbackHumanName,
      );
      return { raw, ...adapted };
    });
  }, [agentNameById, fallbackHumanName, messages, participantMap]);

  const adaptedThreadRoot = useMemo(() => {
    if (!activeThreadRoot) return null;
    return adaptBridgeMessageForRow(
      activeThreadRoot,
      agentNameById,
      participantMap,
      fallbackHumanName,
    );
  }, [activeThreadRoot, agentNameById, fallbackHumanName, participantMap]);

  const adaptedThreadReplies = useMemo(() => {
    const list = activeThreadState?.messages ?? [];
    return list.map((raw) => ({
      raw,
      ...adaptBridgeMessageForRow(raw, agentNameById, participantMap, fallbackHumanName),
    }));
  }, [activeThreadState?.messages, agentNameById, fallbackHumanName, participantMap]);

  const enrichedParticipantMap = useMemo(() => {
    const map = new Map<string, Participant>(participantMap);
    for (const item of adaptedTimeline) {
      if (item.sender && !map.has(item.sender.id)) {
        map.set(item.sender.id, item.sender);
      }
    }
    if (adaptedThreadRoot?.sender && !map.has(adaptedThreadRoot.sender.id)) {
      map.set(adaptedThreadRoot.sender.id, adaptedThreadRoot.sender);
    }
    for (const item of adaptedThreadReplies) {
      if (item.sender && !map.has(item.sender.id)) {
        map.set(item.sender.id, item.sender);
      }
    }
    return map;
  }, [adaptedThreadReplies, adaptedThreadRoot, adaptedTimeline, participantMap]);

  const renderOverrideBadge = (overridden: boolean, overlay = false) => {
    if (!overridden) return null;
    return (
      <span
        className={
          overlay ? styles.policySelectOverride : styles.policyOverrideBadge
        }
      >
        <span className={styles.policyOverrideDot} aria-hidden="true" />
        <span>{t('agents:workshop.bridge.policy.fieldOverridden')}</span>
      </span>
    );
  };

  const renderReplyPreviews = (rootMsg: WorkshopBridgeMessage) => {
    const previews = rootMsg.replyPreviews;
    if (!previews || previews.length === 0) return null;
    return (
      <ol
        className={messageStyles.threadPreviews}
        aria-label={t('chat:message.recentReplies', 'Recent replies')}
      >
        {previews.map((reply) => {
          const { senderName, bodyContent } = resolveBridgeMessageDisplay(
            reply,
            agentNameById,
            fallbackHumanName,
          );
          const preview = formatReplyPreview({ ...reply, content: bodyContent });
          return (
            <li key={reply.id}>
              <Button
                variant="ghost"
                size="caption"
                shape="control"
                data-preview-status={preview.status}
                onClick={() => handleOpenThread(rootMsg.id, reply.id)}
              >
                <strong className={messageStyles.threadPreviewSender}>
                  {senderName}
                </strong>
                {preview.status === 'running' && (
                  <span
                    className={messageStyles.threadPreviewPulse}
                    aria-hidden="true"
                  />
                )}
                <span
                  className={messageStyles.threadPreviewText}
                  data-preview-status={preview.status}
                >
                  {reply.card?.status === 'completed' &&
                    `${t('agents:progress.status.completed', 'Completed')} · `}
                  {preview.text}
                </span>
              </Button>
            </li>
          );
        })}
      </ol>
    );
  };

  const activeThreadReplyCount = activeThreadRoot
    ? Math.max(
        adaptedThreadReplies.length,
        activeThreadRoot.replyCount ?? activeThreadRoot.threadReplyCount ?? 0,
      )
    : 0;

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className={styles.workspace}
      data-bridge-workspace="true"
    >
      {/* Top navigation bar (56px compact single row) */}
      <header className={styles.topBar}>
        <div className={styles.topBarLeft}>
          <button
            type="button"
            className={styles.backButton}
            data-testid="bridge-workspace-back"
            onClick={onBack}
          >
            <ArrowLeftIcon size={15} aria-hidden="true" />
            <span>{t('agents:workshop.bridge.backToWorkshop')}</span>
          </button>

          <span className={styles.topDivider} aria-hidden="true" />

          <div className={styles.identityGroup}>
            <WorkshopPluginGlyph
              icon={plugin.icon}
              kind={plugin.kind}
              category={plugin.category}
              size="sm"
            />
            {pluginInstallations.length > 1 ? (
              <div className={styles.instanceSwitcher}>
                <h1 className="sr-only">{installation.name}</h1>
                <Select
                  variant="compact"
                  size="sm"
                  id="bridge-instance-switcher"
                  label={t('agents:workshop.bridge.instanceLabel')}
                  value={installation.id}
                  groups={[
                    {
                      label: '',
                      options: pluginInstallations.map((inst) => ({
                        value: inst.id,
                        label: inst.name,
                      })),
                    },
                  ]}
                  onValueChange={onSelectInstallation}
                />
              </div>
            ) : (
              <h1 className={styles.title}>{installation.name}</h1>
            )}

            <span className={styles.statusDot} data-state={resolvedStatus.state}>
              {resolvedStatus.label}
            </span>
          </div>
        </div>

        <div className={styles.topBarRight} data-testid="bridge-workspace-tabs">
          <Tabs
            variant="segmented"
            size="sm"
            fitContent
            label={t('agents:workshop.bridge.tabsAria')}
            value={activeTab}
            onValueChange={setActiveTab}
            items={[
              {
                value: 'chats',
                label: t('agents:workshop.bridge.tabs.chats'),
                trailing:
                  bindings.length > 0 ? (
                    <span className={styles.segmentCount}>{bindings.length}</span>
                  ) : undefined,
              },
              {
                value: 'config',
                label: t('agents:workshop.bridge.tabs.config'),
              },
              {
                value: 'diagnostics',
                label: t('agents:workshop.bridge.tabs.diagnostics'),
              },
            ]}
          />
        </div>
      </header>

      {/* Tab 1: Chats (3-column spatial topology: 288px list + Channel-aligned stage + Thread/Policy panel) */}
      {activeTab === 'chats' && (
        <div
          className={styles.chatsSplit}
          data-mobile-view={mobileView}
          data-policy-open={policyOpen ? 'true' : undefined}
          data-thread-open={activeThreadRootId ? 'true' : undefined}
        >
          {/* Left pane: Compact search + sync + progressive status filter + chat list */}
          <aside
            className={styles.chatListPane}
            aria-label={t('agents:workshop.bridge.chatListAria')}
          >
            <div className={styles.chatListControls}>
              <div className={styles.chatListSearchRow}>
                <div className={styles.chatListSearchField}>
                  <SearchField
                    variant="default"
                    label={t('agents:workshop.bridge.searchLabel')}
                    placeholder={t('agents:workshop.bridge.searchPlaceholder')}
                    value={searchQuery}
                    onValueChange={setSearchQuery}
                  />
                </div>
                <IconButton
                  variant="subtle"
                  size="sm"
                  data-testid="bridge-sync-chats-btn"
                  aria-label={
                    syncing
                      ? t('agents:workshop.bridge.syncingChats')
                      : t('agents:workshop.bridge.syncChats')
                  }
                  title={
                    syncing
                      ? t('agents:workshop.bridge.syncingChats')
                      : t('agents:workshop.bridge.syncChats')
                  }
                  loading={syncing}
                  icon={<ArrowsClockwiseIcon size={15} aria-hidden="true" />}
                  onClick={() => void handleSyncChats()}
                />
              </div>

              {showStatusFilter && (
                <div
                  className={styles.statusFilterRow}
                  role="group"
                  aria-label={t('agents:workshop.bridge.statusFilterAria')}
                  data-testid="bridge-chat-status-filter"
                >
                  {(['all', 'enabled', 'paused'] as const).map((option) => {
                    const active = effectiveStatusFilter === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        className={styles.statusFilterBtn}
                        data-active={active ? 'true' : undefined}
                        aria-pressed={active}
                        onClick={() => setStatusFilter(option)}
                      >
                        {t(`agents:workshop.bridge.statusFilter.${option}`)}
                      </button>
                    );
                  })}
                  {hasActiveListFilter && (
                    <span className={styles.chatListCount}>
                      {filteredBindings.length} / {bindings.length}
                    </span>
                  )}
                </div>
              )}

              {!showStatusFilter && hasActiveListFilter && (
                <div className={styles.chatListCountRow}>
                  <span className={styles.chatListCount}>
                    {filteredBindings.length} / {bindings.length}
                  </span>
                </div>
              )}

              {syncNotice && (
                <p
                  className={styles.inlineNotice}
                  data-tone={syncNotice.tone}
                  role={syncNotice.tone === 'error' ? 'alert' : 'status'}
                >
                  {syncNotice.text}
                </p>
              )}

              {bindingsError && (
                <p className={styles.inlineNotice} data-tone="error" role="alert">
                  {bindingsError}
                </p>
              )}
            </div>

            <div className={styles.chatListScroll}>
              {loadingBindings ? (
                <LoadingRegion
                  pending={loadingBindings}
                  label={t('agents:workshop.bridge.loadingChats')}
                  statusVisibility="screen-reader"
                >
                  <div className={styles.skeletonList} aria-hidden="true">
                    {[0, 1, 2, 3].map((idx) => (
                      <div key={idx} className={styles.skeletonChatRow}>
                        <div className={styles.skeletonRowTop}>
                          <span className={styles.skeletonBar} data-width="lg" />
                          <span className={styles.skeletonBar} data-width="xs" />
                        </div>
                        <span className={styles.skeletonBar} data-width="md" />
                      </div>
                    ))}
                  </div>
                </LoadingRegion>
              ) : bindings.length === 0 ? (
                <div className={styles.listEmptyWrap}>
                  <EmptyState
                    icon={<ChatsCircleIcon size={22} aria-hidden="true" />}
                    title={t('agents:workshop.bridge.emptyChatsTitle')}
                    description={t('agents:workshop.bridge.emptyChatsDescription')}
                    action={
                      <Button
                        variant="primary"
                        size="sm"
                        loading={syncing}
                        onClick={() => void handleSyncChats()}
                      >
                        {t('agents:workshop.bridge.syncChats')}
                      </Button>
                    }
                  />
                </div>
              ) : filteredBindings.length === 0 ? (
                <div className={styles.listEmptyWrap}>
                  <EmptyState
                    icon={<ChatsCircleIcon size={22} aria-hidden="true" />}
                    title={t('agents:workshop.bridge.emptySearchTitle')}
                    description={t('agents:workshop.bridge.emptySearchDescription')}
                    action={
                      <Button
                        variant="subtle"
                        size="sm"
                        onClick={() => {
                          setSearchQuery('');
                          setStatusFilter('all');
                        }}
                      >
                        {t('agents:workshop.bridge.clearFilter')}
                      </Button>
                    }
                  />
                </div>
              ) : (
                filteredBindings.map((binding) => {
                  const isSelected = binding.id === selectedBindingId;
                  const chatName = resolveBridgeChatDisplayTitle(binding, titleLabels);
                  const customBotId = resolveCustomChatBotId(binding, defaults);
                  const botDisplay = resolveEffectiveBotDisplay(
                    binding,
                    defaults,
                    participantMap,
                  );
                  const unavailableBotStatus = botDisplay.unavailableStatus;
                  const unavailableBotLabel = unavailableBotStatus
                    ? formatChatBotStatus(unavailableBotStatus, botDisplay.name)
                    : null;
                  const customBotLabel =
                    !unavailableBotStatus && customBotId
                      ? (binding.effectiveBotName?.trim() ||
                        agentNameById.get(customBotId) ||
                        customBotId)
                      : null;
                  const previewText = resolveBridgePreviewText(binding, previewLabels);
                  const hasBotMeta = Boolean(unavailableBotLabel || customBotLabel);
                  const hasExceptionSignal = !binding.enabled || hasBotMeta;
                  const isWorking =
                    (binding.activeTurnCount ?? 0) > 0 ||
                    (!binding.isIsolated && Boolean(workingChannelIds?.has(binding.bubChannelId))) ||
                    (isSelected && selectedHasRunningTurn);
                  const activityTime = formatCompactActivityTime(
                    locale,
                    binding.lastActivityAt,
                  );

                  return (
                    <button
                      key={binding.id}
                      ref={(el) => {
                        if (el) chatRowRefs.current.set(binding.id, el);
                        else chatRowRefs.current.delete(binding.id);
                      }}
                      type="button"
                      className={styles.chatRow}
                      data-testid="bridge-chat-item"
                      data-selected={isSelected ? 'true' : undefined}
                      data-disabled={!binding.enabled ? 'true' : undefined}
                      data-working={isWorking ? 'true' : undefined}
                      aria-current={isSelected ? 'true' : undefined}
                      onKeyDown={(event) => handleChatRowKeyDown(event, binding.id)}
                      onClick={() => {
                        setSelectedBindingId(binding.id);
                        setMobileView('detail');
                      }}
                    >
                      <div className={styles.chatRowTop}>
                        <span className={styles.chatRowName} title={chatName}>
                          {chatName}
                        </span>
                        <span className={styles.chatRowTopRight}>
                          {isWorking && (
                            <span
                              className={styles.chatRowWorking}
                              data-testid="bridge-chat-working"
                              data-working-indicator="true"
                              title={t('agents:workshop.bridge.chatWorking', 'Agent working…')}
                              aria-label={t('agents:workshop.bridge.chatWorking', 'Agent working…')}
                            >
                              <CircleNotchIcon
                                size={13}
                                className="motion-safe:animate-spin"
                                aria-hidden="true"
                              />
                            </span>
                          )}
                          {activityTime ? (
                            <time
                              className={styles.chatRowTime}
                              dateTime={binding.lastActivityAt ?? undefined}
                              title={
                                binding.lastActivityAt
                                  ? formatDateTime(locale, binding.lastActivityAt)
                                  : undefined
                              }
                            >
                              {activityTime}
                            </time>
                          ) : (
                            <span className={styles.chatRowTime}>
                              {t('agents:workshop.bridge.messageCount', {
                                count: binding.messageCount,
                              })}
                            </span>
                          )}
                        </span>
                      </div>

                      <div className={styles.chatRowSub}>
                        {!binding.enabled && (
                          <span className={styles.chatRowPaused}>
                            {t('agents:workshop.bridge.disabledBadge')}
                          </span>
                        )}
                        {!binding.enabled && hasBotMeta && (
                          <span className={styles.metaSep} aria-hidden="true">
                            ·
                          </span>
                        )}
                        {unavailableBotStatus && unavailableBotLabel ? (
                          <span
                            className={styles.chatRowBotStatus}
                            data-testid="bridge-chat-bot-status"
                            data-bot-status={unavailableBotStatus}
                            title={unavailableBotLabel}
                          >
                            <span className={styles.chatRowBotStatusText}>
                              {unavailableBotLabel}
                            </span>
                          </span>
                        ) : customBotLabel ? (
                          <span
                            className={styles.chatRowBotOverride}
                            title={customBotLabel}
                          >
                            {customBotLabel}
                          </span>
                        ) : null}
                        {hasExceptionSignal && previewText && (
                          <span className={styles.metaSep} aria-hidden="true">
                            ·
                          </span>
                        )}
                        {previewText ? (
                          <span className={styles.chatRowPreview}>{previewText}</span>
                        ) : isWorking ? (
                          <span className={styles.chatRowEmpty}>
                            {t('agents:workshop.bridge.chatWorking', 'Agent working…')}
                          </span>
                        ) : !hasExceptionSignal ? (
                          <span className={styles.chatRowEmpty}>
                            {t('agents:workshop.bridge.messages.emptyTitle')}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Center stage: Single-row chat header with inline policy summary + Channel-aligned timeline */}
          <section className={styles.chatDetailPane}>
            {!selectedBinding ? (
              <div className={styles.detailEmpty}>
                <EmptyState
                  icon={<ChatsCircleIcon size={24} aria-hidden="true" />}
                  title={t('agents:workshop.bridge.selectChatTitle')}
                  description={t('agents:workshop.bridge.selectChatDescription')}
                />
              </div>
            ) : (
              <>
                <div className={styles.detailHeader}>
                  <div className={styles.detailTitleRow}>
                    <button
                      type="button"
                      className={styles.mobileBackButton}
                      onClick={() => setMobileView('list')}
                    >
                      <ArrowLeftIcon size={14} aria-hidden="true" />
                      <span>{t('agents:workshop.bridge.backToChats')}</span>
                    </button>

                    <h2 className={styles.detailTitle} title={selectedChatDisplayName}>
                      {selectedChatDisplayName}
                    </h2>

                    {!selectedBinding.isIsolated && (
                      <div className={styles.detailIsolateWrap}>
                        <Button
                          variant="outline-subtle"
                          size="xs"
                          data-testid="bridge-isolate-btn"
                          loading={isolating}
                          onClick={() => void handleIsolate()}
                        >
                          {isolating
                            ? t('agents:workshop.bridge.isolatingButton')
                            : t('agents:workshop.bridge.isolateButton')}
                        </Button>
                      </div>
                    )}

                    {effectivePolicy && (
                      <span
                        className={styles.detailPolicySummary}
                        data-testid="bridge-policy-summary"
                        aria-label={t('agents:workshop.bridge.policy.summaryAria')}
                        title={policySummaryText}
                      >
                        <span>{triggerModeLabel(effectivePolicy.triggerMode)}</span>
                        <span className={styles.metaSep} aria-hidden="true">
                          ·
                        </span>
                        <span>{replyModeLabel(effectivePolicy.replyMode)}</span>
                        {selectedOverrideCount > 0 && (
                          <>
                            <span className={styles.metaSep} aria-hidden="true">
                              ·
                            </span>
                            <span className={styles.detailPolicyCustomized}>
                              {t('agents:workshop.bridge.policy.summaryCustomized', {
                                count: selectedOverrideCount,
                              })}
                            </span>
                          </>
                        )}
                      </span>
                    )}
                  </div>

                  <div className={styles.detailActions}>
                    <Switch
                      data-testid="bridge-chat-enabled-switch"
                      aria-label={t('agents:workshop.bridge.enabledSwitchLabel', {
                        name: selectedChatDisplayName,
                      })}
                      title={t('agents:workshop.bridge.enabledSwitchLabel', {
                        name: selectedChatDisplayName,
                      })}
                      checked={selectedBinding.enabled}
                      disabled={togglingEnabled}
                      onCheckedChange={(checked) =>
                        void handleToggleEnabled(checked)
                      }
                    />

                    <Button
                      variant={policyOpen ? 'outline' : 'subtle'}
                      size="sm"
                      data-testid="bridge-chat-policy-toggle"
                      aria-expanded={policyOpen}
                      aria-controls={
                        policyOpen ? 'bridge-policy-inspector' : undefined
                      }
                      onClick={handleTogglePolicyPanel}
                    >
                      <SlidersHorizontalIcon size={14} aria-hidden="true" />
                      <span>{t('agents:workshop.bridge.policyToggle')}</span>
                      {selectedOverrideCount > 0 && (
                        <span
                          className={styles.policyDot}
                          aria-label={t('agents:workshop.bridge.policyCustomized')}
                        />
                      )}
                    </Button>
                  </div>
                </div>

                {!selectedBinding.enabled && (
                  <div className={styles.detailBannerStrip} role="status">
                    {t('agents:workshop.bridge.messages.disabledNotice')}
                  </div>
                )}

                {selectedBinding.enabled && selectedBotDisplay?.unavailableStatus && (
                  <div
                    className={`${styles.detailBannerStrip} ${styles.detailBannerActionable}`}
                    data-testid="bridge-bot-unavailable-banner"
                    data-bot-status={selectedBotDisplay.unavailableStatus}
                    data-tone={
                      selectedBotDisplay.unavailableStatus === 'offline'
                        ? 'warning'
                        : 'error'
                    }
                    role="status"
                  >
                    <span className={styles.detailBannerLead}>
                      <span className={styles.detailBannerDot} aria-hidden="true" />
                      <span>
                        {formatUnavailableBannerText(
                          selectedBotDisplay.unavailableStatus,
                          selectedBotDisplay.name,
                        )}
                      </span>
                    </span>
                    <div className={styles.detailBannerAction}>
                      {selectedBotDisplay.canResetToDefault ? (
                        <Button
                          variant="outline"
                          size="xs"
                          data-testid="bridge-bot-reset-default-btn"
                          loading={resettingBot}
                          onClick={() => void handleResetBotToDefault()}
                        >
                          {resettingBot
                            ? t(
                                'agents:workshop.bridge.botUnavailable.resettingToDefault',
                              )
                            : t(
                                'agents:workshop.bridge.botUnavailable.resetToDefault',
                              )}
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="xs"
                          data-testid="bridge-bot-switch-btn"
                          onClick={handleSwitchBot}
                        >
                          {t('agents:workshop.bridge.botUnavailable.switchAgent')}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {detailNotice && (
                  <div
                    className={styles.detailBannerStrip}
                    data-tone={detailNotice.tone}
                    role={detailNotice.tone === 'error' ? 'alert' : 'status'}
                  >
                    {detailNotice.text}
                  </div>
                )}

                {/* Channel-aligned message feed */}
                <div className={styles.messagesStage}>
                  <section
                    ref={feedScrollerRef}
                    className={`${messageStyles.feed} ${styles.bridgeFeed}`}
                    data-testid="bridge-chat-messages"
                    data-message-scroller=""
                    data-jump-visible={jumpVisible || undefined}
                    aria-label={t('chat:timeline.historyAria', 'Channel message history')}
                    onScroll={(event) => {
                      const el = event.currentTarget;
                      const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
                      const atBottom = dist < BOTTOM_THRESHOLD_PX;
                      followBottomRef.current = atBottom;
                      setJumpVisible(!atBottom && el.scrollHeight > el.clientHeight + 200);
                    }}
                  >
                    {messagesHasMore && !loadingMessages && (
                      <div className={messageStyles.edge} data-history-space="true">
                        <Button
                          variant="outline"
                          size="sm"
                          data-testid="bridge-load-older-btn"
                          loading={loadingOlderMessages}
                          disabled={loadingOlderMessages}
                          onClick={() => void loadOlderMessages()}
                        >
                          {loadingOlderMessages
                            ? t('chat:message.loadingOlder', 'Loading older…')
                            : t('chat:message.loadOlder', 'Load older messages')}
                        </Button>
                      </div>
                    )}

                    <JumpToLatestButton
                      visible={jumpVisible}
                      newMessageCount={0}
                      onClick={() => {
                        const el = feedScrollerRef.current;
                        if (!el) return;
                        followBottomRef.current = true;
                        setJumpVisible(false);
                        el.scrollTop = el.scrollHeight;
                      }}
                    />

                    {loadingMessages ? (
                      <LoadingRegion
                        pending={loadingMessages}
                        label={t('agents:workshop.bridge.messages.loading')}
                        statusVisibility="screen-reader"
                      >
                        <div
                          className={styles.skeletonMessages}
                          aria-hidden="true"
                        >
                          {[0, 1, 2].map((idx) => (
                            <div key={idx} className={styles.skeletonMessageRow}>
                              <span
                                className={styles.skeletonAvatar}
                                data-shape={idx === 1 ? 'squircle' : 'circle'}
                              />
                              <div className={styles.skeletonMessageContent}>
                                <div className={styles.skeletonRowTop}>
                                  <span
                                    className={styles.skeletonBar}
                                    data-width="sm"
                                  />
                                  <span
                                    className={styles.skeletonBar}
                                    data-width="xs"
                                  />
                                </div>
                                <span
                                  className={styles.skeletonBar}
                                  data-width="full"
                                />
                                <span
                                  className={styles.skeletonBar}
                                  data-width="lg"
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      </LoadingRegion>
                    ) : messagesError ? (
                      <div className={styles.messagesState} role="alert">
                        <span>{messagesError}</span>
                        <Button
                          variant="subtle"
                          size="sm"
                          onClick={() => void loadMessages(selectedBinding.id)}
                        >
                          {t('agents:workshop.bridge.messages.retry')}
                        </Button>
                      </div>
                    ) : adaptedTimeline.length === 0 ? (
                      <div className={styles.messagesState}>
                        <EmptyState
                          icon={<ChatsCircleIcon size={22} aria-hidden="true" />}
                          title={t('agents:workshop.bridge.messages.emptyTitle')}
                          description={t(
                            'agents:workshop.bridge.messages.emptyDescription',
                          )}
                        />
                      </div>
                    ) : (
                      <ol className={styles.bridgeFeedList}>
                        {adaptedTimeline.map((item, index) => {
                          const prev = adaptedTimeline[index - 1];
                          const next = adaptedTimeline[index + 1];
                          const replies = item.raw.replyPreviews;
                          const stackPrevious =
                            !prev?.raw.replyPreviews?.length &&
                            continuesMessageGroup(prev?.msg, item.msg);
                          const stackNext =
                            Boolean(next) &&
                            !replies?.length &&
                            continuesMessageGroup(item.msg, next!.msg);
                          const day =
                            index === 0 ||
                            calendarDay(toUnixSeconds(prev!.msg.createdAt)) !==
                              calendarDay(toUnixSeconds(item.msg.createdAt));
                          const hasRunningReply = Boolean(
                            replies?.some(
                              (r) =>
                                r.card?.status === 'running' ||
                                r.card?.status === 'waiting_approval',
                            ) ||
                              (activeThreadRootId === item.raw.id &&
                                activeThreadState &&
                                hasRunningTurnInMessages(activeThreadState.messages)),
                          );

                          return (
                            <li key={item.msg.id}>
                              <BuzzMessageRow
                                msg={item.msg}
                                sender={item.sender}
                                participantMap={enrichedParticipantMap}
                                currentUserId={currentUserId}
                                serverHttp={serverHttp}
                                layout={stackPrevious ? 'continuation' : 'timeline'}
                                stackPrevious={stackPrevious}
                                stackNext={stackNext}
                                day={day}
                                alignViewer={false}
                                isLast={index === adaptedTimeline.length - 1}
                                threadOpen={item.msg.id === activeThreadRootId}
                                disableCopyLink
                                onOpenThread={(id) => handleOpenThread(id)}
                                onReply={
                                  (item.msg.replyCount ?? 0) > 0
                                    ? () => handleOpenThread(item.msg.id)
                                    : undefined
                                }
                                hasRunningReply={hasRunningReply}
                                replyPreview={renderReplyPreviews(item.raw)}
                                onOpenMedia={onOpenMedia}
                                onOpenTerminal={onOpenTerminal}
                                onOpenAgentProfile={onOpenAgentProfile}
                              />
                            </li>
                          );
                        })}
                      </ol>
                    )}

                    <div className={messageStyles.timelineEnd} aria-hidden="true" />
                  </section>
                </div>
              </>
            )}
          </section>

          {/* Right Thread Panel (Channel-aligned; mutually exclusive with Policy Inspector) */}
          {selectedBinding && activeThreadRoot && adaptedThreadRoot && (
            <>
              <div
                className={styles.policyBackdrop}
                aria-hidden="true"
                onClick={() => setActiveThreadRootId(null)}
              />
              <aside
                className={styles.bridgeThreadPanel}
                data-testid="bridge-thread-panel"
                aria-label={t('chat:thread.messagesAria', 'Thread messages')}
              >
                <header className={styles.bridgeThreadHeader}>
                  <div className={styles.bridgeThreadHeaderCopy}>
                    <h3 className={styles.bridgeThreadTitle}>
                      {t('common:nav.thread', 'Thread')}
                    </h3>
                    <span className={styles.bridgeThreadSubtitle}>
                      {selectedChatDisplayName} ·{' '}
                      {t(
                        'chat:message.threadReplies',
                        '{count, plural, =0 {No replies} one {# reply} other {# replies}}',
                        { count: activeThreadReplyCount },
                      )}
                    </span>
                  </div>
                  <IconButton
                    size="sm"
                    data-testid="bridge-thread-close-btn"
                    aria-label={t('chat:thread.closeThread', 'Close thread')}
                    title={t('chat:thread.closeThread', 'Close thread')}
                    icon={<XIcon size={15} aria-hidden="true" />}
                    onClick={() => setActiveThreadRootId(null)}
                  />
                </header>

                <div className={messageStyles.threadHistoryFrame} data-thread-history-frame="">
                  <section
                    ref={threadScrollerRef}
                    className={messageStyles.threadHistory}
                    data-message-scroller=""
                    aria-label={t('chat:thread.messagesAria', 'Thread messages')}
                    tabIndex={0}
                  >
                    <div data-thread-rows="">
                      <div className={messageStyles.threadRootWrap} data-thread-root="">
                        <BuzzMessageRow
                          msg={adaptedThreadRoot.msg}
                          sender={adaptedThreadRoot.sender}
                          participantMap={enrichedParticipantMap}
                          currentUserId={currentUserId}
                          serverHttp={serverHttp}
                          layout="thread"
                          alignViewer={false}
                          inThread
                          isLast={adaptedThreadReplies.length === 0}
                          disableCopyLink
                          onOpenMedia={onOpenMedia}
                          onOpenTerminal={onOpenTerminal}
                          onOpenAgentProfile={onOpenAgentProfile}
                        />
                      </div>

                      {activeThreadReplyCount > 0 && (
                        <div className={messageStyles.threadRepliesDivider}>
                          <span>
                            {t(
                              'chat:message.threadReplies',
                              '{count, plural, =0 {No replies} one {# reply} other {# replies}}',
                              { count: activeThreadReplyCount },
                            )}
                          </span>
                        </div>
                      )}

                      {activeThreadState?.hasMore && adaptedThreadReplies.length > 0 && (
                        <div className={styles.bridgeThreadEdge}>
                          <Button
                            variant="outline"
                            size="xs"
                            loading={activeThreadState.loadingOlder}
                            disabled={activeThreadState.loadingOlder}
                            onClick={() =>
                              void loadThreadReplies(selectedBinding.id, activeThreadRoot.id, {
                                before: adaptedThreadReplies[0]!.raw.id,
                              })
                            }
                          >
                            {activeThreadState.loadingOlder
                              ? t('chat:message.loadingOlder', 'Loading older…')
                              : t('chat:message.loadOlder', 'Load older messages')}
                          </Button>
                        </div>
                      )}

                      {activeThreadState?.loading && adaptedThreadReplies.length === 0 && (
                        <div className={messageStyles.threadStatusNotice} role="status">
                          {t('agents:workshop.bridge.messages.loadingReplies')}
                        </div>
                      )}

                      {activeThreadState?.error && adaptedThreadReplies.length === 0 && (
                        <div className={messageStyles.threadStatusNotice} role="alert">
                          <span>{activeThreadState.error}</span>
                          <button
                            type="button"
                            className={messageStyles.threadRetryButton}
                            onClick={() =>
                              void loadThreadReplies(selectedBinding.id, activeThreadRoot.id)
                            }
                          >
                            {t('agents:workshop.bridge.messages.retry')}
                          </button>
                        </div>
                      )}

                      <ol className={messageStyles.threadList}>
                        {adaptedThreadReplies.map((item, index) => {
                          const prev = adaptedThreadReplies[index - 1];
                          const next = adaptedThreadReplies[index + 1];
                          const stackPrevious = continuesMessageGroup(prev?.msg, item.msg);
                          const stackNext = next
                            ? continuesMessageGroup(item.msg, next.msg)
                            : false;
                          const day =
                            index > 0 &&
                            calendarDay(toUnixSeconds(prev!.msg.createdAt)) !==
                              calendarDay(toUnixSeconds(item.msg.createdAt));

                          return (
                            <li key={item.msg.id} className={messageStyles.replyItem}>
                              <BuzzMessageRow
                                msg={item.msg}
                                sender={item.sender}
                                participantMap={enrichedParticipantMap}
                                currentUserId={currentUserId}
                                serverHttp={serverHttp}
                                layout={stackPrevious ? 'continuation' : 'thread'}
                                stackPrevious={stackPrevious}
                                stackNext={stackNext}
                                day={day}
                                alignViewer={false}
                                inThread
                                isLast={index === adaptedThreadReplies.length - 1}
                                highlighted={item.msg.id === threadHighlightId}
                                disableCopyLink
                                onOpenMedia={onOpenMedia}
                                onOpenTerminal={onOpenTerminal}
                                onOpenAgentProfile={onOpenAgentProfile}
                              />
                            </li>
                          );
                        })}
                      </ol>

                      <div className={messageStyles.timelineEnd} aria-hidden="true" />
                    </div>
                  </section>
                </div>
              </aside>
            </>
          )}

          {/* Right 360px Policy Inspector Sidebar (collapsed by default; mutually exclusive with Thread Panel) */}
          {selectedBinding && policyOpen && (
            <>
              <div
                className={styles.policyBackdrop}
                aria-hidden="true"
                onClick={() => setPolicyOpen(false)}
              />
              <aside
                id="bridge-policy-inspector"
                className={styles.policyInspector}
                data-testid="bridge-chat-policy-panel"
                aria-label={t('agents:workshop.bridge.policy.inspectorAria')}
              >
                <div className={styles.policyHeader}>
                  <div className={styles.policyHeaderCopy}>
                    <h3 className={styles.policyHeading}>
                      {t('agents:workshop.bridge.policy.heading')}
                    </h3>
                    <button
                      type="button"
                      className={styles.chatIdButton}
                      data-copied={copiedChatId ? 'true' : undefined}
                      aria-label={
                        copiedChatId
                          ? `${selectedBinding.externalChatId} (${t('agents:workshop.bridge.copiedChatId')})`
                          : `${selectedBinding.externalChatId} — ${t('agents:workshop.bridge.copyChatId')}`
                      }
                      title={
                        copiedChatId
                          ? t('agents:workshop.bridge.copiedChatId')
                          : t('agents:workshop.bridge.copyChatId')
                      }
                      onClick={() =>
                        handleCopyChatId(selectedBinding.externalChatId)
                      }
                    >
                      <span className={styles.chatIdValue}>
                        {selectedBinding.externalChatId}
                      </span>
                      {copiedChatId ? (
                        <>
                          <CheckIcon size={12} aria-hidden="true" />
                          <span className={styles.chatIdCopied}>
                            {t('agents:workshop.bridge.copiedChatId')}
                          </span>
                        </>
                      ) : (
                        <CopyIcon size={12} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  <IconButton
                    size="sm"
                    data-testid="bridge-policy-close-btn"
                    aria-label={t('agents:workshop.bridge.policy.closeAria')}
                    title={t('agents:workshop.bridge.policy.closeAria')}
                    icon={<XIcon size={15} aria-hidden="true" />}
                    onClick={() => setPolicyOpen(false)}
                  />
                </div>

                <div className={styles.policyBody}>
                  <div className={styles.policyFieldsStack}>
                    <div className={styles.policySelectField}>
                      <Select
                        variant="field"
                        id="bridge-policy-bot"
                        triggerAttributes={{
                          'data-testid': 'bridge-policy-bot-select',
                        }}
                        label={t('agents:workshop.bridge.policy.botLabel')}
                        value={policyForm.botId}
                        groups={[{ label: '', options: botSelectOptions }]}
                        onValueChange={(next) =>
                          setPolicyForm((prev) => ({ ...prev, botId: next }))
                        }
                      />
                      {renderOverrideBadge(botOverridden, true)}
                    </div>

                    <div className={styles.policySelectField}>
                      <Select
                        variant="field"
                        id="bridge-policy-trigger"
                        label={t(
                          'agents:workshop.bridge.policy.triggerModeLabel',
                        )}
                        value={policyForm.triggerMode}
                        groups={[
                          {
                            label: '',
                            options: [
                              {
                                value: INHERIT_SENTINEL,
                                label: t(
                                  'agents:workshop.bridge.policy.inheritOption',
                                  {
                                    value: triggerModeLabel(
                                      defaults.groupTrigger,
                                    ),
                                  },
                                ),
                              },
                              {
                                value: 'mention',
                                label: triggerModeLabel('mention'),
                              },
                              { value: 'all', label: triggerModeLabel('all') },
                              {
                                value: 'thread_no_mention',
                                label: triggerModeLabel('thread_no_mention'),
                              },
                            ],
                          },
                        ]}
                        onValueChange={(next) =>
                          setPolicyForm((prev) => ({
                            ...prev,
                            triggerMode: next,
                          }))
                        }
                      />
                      {renderOverrideBadge(triggerOverridden, true)}
                    </div>

                    <div className={styles.policySelectField}>
                      <Select
                        variant="field"
                        id="bridge-policy-reply-mode"
                        label={t('agents:workshop.bridge.policy.replyModeLabel')}
                        value={policyForm.replyMode}
                        groups={[
                          {
                            label: '',
                            options: [
                              {
                                value: INHERIT_SENTINEL,
                                label: t(
                                  'agents:workshop.bridge.policy.inheritOption',
                                  {
                                    value: replyModeLabel(defaults.replyMode),
                                  },
                                ),
                              },
                              {
                                value: 'interactive_card',
                                label: replyModeLabel('interactive_card'),
                              },
                              {
                                value: 'plain_text',
                                label: replyModeLabel('plain_text'),
                              },
                            ],
                          },
                        ]}
                        onValueChange={(next) =>
                          setPolicyForm((prev) => ({ ...prev, replyMode: next }))
                        }
                      />
                      {renderOverrideBadge(replyModeOverridden, true)}
                    </div>

                    <div className={styles.policySelectField}>
                      <Select
                        variant="field"
                        id="bridge-policy-reply-target"
                        label={t(
                          'agents:workshop.bridge.policy.replyTargetLabel',
                        )}
                        value={policyForm.replyTarget}
                        groups={[
                          {
                            label: '',
                            options: [
                              {
                                value: INHERIT_SENTINEL,
                                label: t(
                                  'agents:workshop.bridge.policy.inheritOption',
                                  {
                                    value: replyTargetLabel(
                                      defaults.replyTarget,
                                    ),
                                  },
                                ),
                              },
                              {
                                value: 'thread',
                                label: replyTargetLabel('thread'),
                              },
                              {
                                value: 'reply_quote',
                                label: replyTargetLabel('reply_quote'),
                              },
                              { value: 'chat', label: replyTargetLabel('chat') },
                            ],
                          },
                        ]}
                        onValueChange={(next) =>
                          setPolicyForm((prev) => ({
                            ...prev,
                            replyTarget: next,
                          }))
                        }
                      />
                      {renderOverrideBadge(replyTargetOverridden, true)}
                    </div>
                  </div>

                  {/* Advanced Overrides (collapsed unless any advanced field is overridden) */}
                  <details
                    className={styles.policyAdvanced}
                    data-testid="bridge-policy-advanced"
                    open={advancedOpen}
                    onToggle={(event) =>
                      setAdvancedOpen(event.currentTarget.open)
                    }
                  >
                    <summary className={styles.policyAdvancedSummary}>
                      <span className={styles.policyAdvancedLabel}>
                        {t('agents:workshop.bridge.policy.advancedSection')}
                      </span>
                      {advancedFormOverrideCount > 0 && (
                        <span className={styles.policyAdvancedCount}>
                          {t('agents:workshop.bridge.policy.advancedCount', {
                            count: advancedFormOverrideCount,
                          })}
                        </span>
                      )}
                    </summary>

                    <div className={styles.policyAdvancedBody}>
                      <div className={styles.policySelectField}>
                        <Select
                          variant="field"
                          id="bridge-policy-thread-isolation"
                          label={t(
                            'agents:workshop.bridge.policy.threadIsolationLabel',
                          )}
                          value={policyForm.threadIsolation}
                          groups={[
                            {
                              label: '',
                              options: [
                                {
                                  value: INHERIT_SENTINEL,
                                  label: t(
                                    'agents:workshop.bridge.policy.inheritOption',
                                    {
                                      value: threadIsolationLabel(
                                        defaults.threadIsolation,
                                      ),
                                    },
                                  ),
                                },
                                {
                                  value: 'auto',
                                  label: threadIsolationLabel('auto'),
                                },
                                {
                                  value: 'channel',
                                  label: threadIsolationLabel('channel'),
                                },
                              ],
                            },
                          ]}
                          onValueChange={(next) =>
                            setPolicyForm((prev) => ({
                              ...prev,
                              threadIsolation: next,
                            }))
                          }
                        />
                        {renderOverrideBadge(threadIsolationOverridden, true)}
                      </div>

                      <div className={styles.policySelectField}>
                        <Select
                          variant="field"
                          id="bridge-policy-reactions"
                          label={t('agents:workshop.bridge.policy.reactionsLabel')}
                          value={policyForm.reactionsEnabled}
                          groups={[
                            {
                              label: '',
                              options: [
                                {
                                  value: INHERIT_SENTINEL,
                                  label: t(
                                    'agents:workshop.bridge.policy.inheritOption',
                                    {
                                      value: defaults.reactionsEnabled
                                        ? t(
                                            'agents:workshop.bridge.policy.reactionsOn',
                                          )
                                        : t(
                                            'agents:workshop.bridge.policy.reactionsOff',
                                          ),
                                    },
                                  ),
                                },
                                {
                                  value: 'true',
                                  label: t(
                                    'agents:workshop.bridge.policy.reactionsOn',
                                  ),
                                },
                                {
                                  value: 'false',
                                  label: t(
                                    'agents:workshop.bridge.policy.reactionsOff',
                                  ),
                                },
                              ],
                            },
                          ]}
                          onValueChange={(next) =>
                            setPolicyForm((prev) => ({
                              ...prev,
                              reactionsEnabled: next,
                            }))
                          }
                        />
                        {renderOverrideBadge(reactionsOverridden, true)}
                      </div>

                      <div className={styles.policyField}>
                        <div className={styles.policyLabelRow}>
                          <label
                            className={styles.policyLabel}
                            htmlFor="bridge-policy-context-limit"
                          >
                            {t('agents:workshop.bridge.policy.contextLimitLabel')}
                          </label>
                          <div className={styles.policyLabelMetaGroup}>
                            {renderOverrideBadge(contextLimitOverridden)}
                            <span className={styles.policyFieldMeta}>
                              {t('agents:workshop.bridge.policy.contextLimitHint')}
                            </span>
                          </div>
                        </div>
                        <Input
                          id="bridge-policy-context-limit"
                          type="number"
                          inputMode="numeric"
                          min={BRIDGE_CONTEXT_HISTORY_MIN}
                          max={BRIDGE_CONTEXT_HISTORY_MAX}
                          step={1}
                          value={policyForm.contextHistoryLimit}
                          placeholder={t(
                            'agents:workshop.bridge.policy.contextLimitPlaceholder',
                            { count: defaults.contextHistoryLimit },
                          )}
                          onChange={(event) =>
                            setPolicyForm((prev) => ({
                              ...prev,
                              contextHistoryLimit: event.target.value,
                            }))
                          }
                        />
                      </div>

                      <div className={styles.policyField}>
                        <div className={styles.policyLabelRow}>
                          <label
                            className={styles.policyLabel}
                            htmlFor="bridge-policy-system-prompt"
                          >
                            {t('agents:workshop.bridge.policy.systemPromptLabel')}
                          </label>
                          <div className={styles.policyLabelMetaGroup}>
                            {renderOverrideBadge(systemPromptOverridden)}
                            <span className={styles.policyFieldMeta}>
                              {policyForm.systemPromptAppend.length} /{' '}
                              {BRIDGE_SYSTEM_PROMPT_MAX_CHARS}
                            </span>
                          </div>
                        </div>
                        <Textarea
                          id="bridge-policy-system-prompt"
                          surface="inset"
                          rows={3}
                          maxLength={BRIDGE_SYSTEM_PROMPT_MAX_CHARS}
                          value={policyForm.systemPromptAppend}
                          placeholder={t(
                            'agents:workshop.bridge.policy.systemPromptPlaceholder',
                          )}
                          onChange={(event) =>
                            setPolicyForm((prev) => ({
                              ...prev,
                              systemPromptAppend: event.target.value,
                            }))
                          }
                        />
                      </div>
                    </div>
                  </details>
                </div>

                {/* Sticky footer: rendered only when dirty, resettable, or showing feedback */}
                {showPolicyFooter && (
                  <div className={styles.policyFooter}>
                    {(showPolicySave || showPolicyReset) && (
                      <div className={styles.policyActions}>
                        {showPolicySave && (
                          <Button
                            variant="primary"
                            size="sm"
                            data-testid="bridge-policy-save-btn"
                            loading={savingPolicy}
                            disabled={!policyDirty}
                            onClick={() => void handleSavePolicy()}
                          >
                            {savingPolicy
                              ? t('agents:workshop.bridge.policy.saving')
                              : t('agents:workshop.bridge.policy.save')}
                          </Button>
                        )}
                        {showPolicyReset && (
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={savingPolicy}
                            onClick={() => void handleResetPolicy()}
                          >
                            {t('agents:workshop.bridge.policy.resetAll')}
                          </Button>
                        )}
                      </div>
                    )}

                    {policyFeedback && (
                      <span
                        className={styles.policyFeedback}
                        data-tone={policyFeedback.tone}
                        role={policyFeedback.tone === 'error' ? 'alert' : 'status'}
                      >
                        {policyFeedback.text}
                      </span>
                    )}
                  </div>
                )}
              </aside>
            </>
          )}
        </div>
      )}

      {/* Tab 2: Config (reuses WorkshopConfigPanel in embedded mode) */}
      {activeTab === 'config' && (
        <div className={styles.embeddedPane}>
          <div className={styles.embeddedInner}>
            <WorkshopConfigPanel
              embeddedTab="config"
              serverHttp={serverHttp}
              plugin={plugin}
              installation={installation}
              pluginInstallations={pluginInstallations}
              agents={agents}
              onTryAgent={onTryAgent}
              onSelectInstallation={onSelectInstallation}
              onInstallAnother={onInstallAnother}
              onClose={onBack}
              onChanged={onChanged}
            />
          </div>
        </div>
      )}

      {/* Tab 3: Diagnostics (reuses WorkshopConfigPanel in embedded mode) */}
      {activeTab === 'diagnostics' && (
        <div className={styles.embeddedPane}>
          <div className={styles.embeddedInner}>
            <WorkshopConfigPanel
              embeddedTab="diagnostics"
              serverHttp={serverHttp}
              plugin={plugin}
              installation={installation}
              pluginInstallations={pluginInstallations}
              agents={agents}
              onTryAgent={onTryAgent}
              onSelectInstallation={onSelectInstallation}
              onInstallAnother={onInstallAnother}
              onClose={onBack}
              onChanged={onChanged}
            />
          </div>
        </div>
      )}
    </main>
  );
}
