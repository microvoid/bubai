import {
  BubaiClient,
  groupDmLabel,
  isPermissionAskFor,
  type ActiveWorkingTurn,
  type AgentProgressSnapshot,
  type AgentSchedule,
  type BotmuxPendingAsk,
  type MessageMention,
  type WorkspaceTurnUsageState,
} from '@bubai/chat-client';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';
import { hydrateUserLocale, registerServerLocaleSync, setLocalePreference, translate, useLocale } from './shared/i18n';
import { useActivityFeed } from './features/activity/use-activity-feed';
import { lastChannelId, rememberChannel } from './features/channel-navigation/last-channel';
import { ResizableSidebar } from './features/channel-navigation/ResizableSidebar';
import { ConversationSection, useConversationSections } from './features/channel-navigation/ConversationSections';
import {
  getChannelDisplayName,
  getChannelDisplayTitle,
  isUntitledChannel,
  type ChannelAutoTitleStatus,
} from './features/channel-navigation/channel-display';
import { NewConversation } from './features/channel-navigation/NewConversation';
import { Dialog } from './design-system/ui/Dialog';
import { SidebarFrame } from './features/channel-navigation/SidebarFrame';
import {
  ChannelHeaderIdentity,
  ChannelMembersDialog,
  type ChannelMember,
} from './features/channel-navigation/ChannelMembers';
import { ChannelPinsButton, ChannelPinsPanel } from './features/channel-navigation/ChannelPins';
import { ChannelRunningSchedulesButton } from './features/channel-navigation/ChannelSchedulesButton';
import { getActiveNarrativeText } from './features/messages/progress-narrative';
import {
  SidebarChannelRow,
  hasSidebarUnread,
  type SidebarGroup,
} from './features/channel-navigation/SidebarChannelRow';
import sidebarRowStyles from './features/channel-navigation/SidebarChannelRow.module.css';
import { writeClipboardText } from './shared/clipboard';
import {
  QuotaErrorBanner,
  parseQuotaErrorResponse,
  type QuotaErrorState,
} from './features/auth/QuotaErrorBanner';
import { activeModal } from './design-system/overlayLayer';
import { AlertDialog } from './design-system/ui/AlertDialog';
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from './design-system/ui/Menu';
import { Select } from './design-system/ui/Select';
import { useToastNotification } from './design-system/ui/Toast';
import { ChannelHistoryCache, applyMessageEdit, applyMessageEditInOrder, type HistoryPage, type ReadPage } from './features/messages/channel-history';
import { subscribeHistoryRevocations } from './features/messages/channel-history-storage';
import { MessageOutbox, type OutboxMessage, type OutboxStatus } from './features/messages/message-outbox';
import { VisibleReadQueue } from './features/messages/visible-read-queue';
import { BuzzChannelTimeline, type BuzzChannelTimelineProps } from './features/messages/BuzzChannelTimeline';
import { BuzzInlineThreadSheet } from './features/messages/BuzzInlineThreadSheet';
import { TurnUsageProvider } from './features/messages/TurnUsageContext';
import type { MediaViewerSelection } from './features/messages/BuzzMediaViewer';
import {
  ComposerScopeProvider,
  useComposerDockRef,
} from './features/messages/composer-overlay';
import type { ReactionGroup } from './features/messages/MessageReactions';
import { fetchMessageRawThread } from './features/messages/raw-thread-export';
import {
  ProseMirrorComposer,
  seedSavedComposerDraft,
  type ProseMirrorComposerHandle,
  type UploadedAttachment,
} from './features/messages/ProseMirrorComposer';
import {
  buildMentionCandidates,
  findMentionedNonMemberAgents,
  type ChannelMembersState,
} from './features/conversation/MentionCompletions';
import type { ChatMessage as Message, MessageFocus, Participant } from './features/messages/types';
import type {
  BuzzPageSearchHandle,
  BuzzPageSearchProps,
} from './features/search/BuzzPageSearch';
import {
  SlashCommandProvider,
  type SlashCommandBaseContext,
  type SlashCommandChannel,
  type SlashCommandParticipant,
} from './features/slash-commands';
import { useWorkspaceHistory, type WorkspacePage } from './features/channel-navigation/use-workspace-history';
import { buildChannelLink, parseRouteString, parseWorkspaceRoute } from './features/channel-navigation/workspace-route';
import { WORKSPACE_ENTRY_PATH } from './features/home/home-route';
import { isWorkshopEnabled, useWorkshopEnabled } from './shared/workshop-flag';
import {
  clearWorkshopSnapshotCache,
  prefetchWorkshopSnapshot,
} from './features/workshop/workshop-cache';
import { readView, writeView } from './shared/view-state';
import workspaceStyles from './Workspace.module.css';
import messageStyles from './features/messages/Messages.module.css';
import { appearance, useAppearance } from './shared/theme/service';
import { apiFetch, AUTH_SERVER_HTTP, buildAuthenticatedWsUrl, desktopAuthFetch, notifyUnauthorized, syncDesktopBridgeSession } from './features/auth/auth-client';
import { classifyWsSessionProbeResult } from './features/realtime/ws-reconnect.policy';
import { createTracedFetch, trackEvent } from './shared/telemetry';
import { appNotify, appSetBadge, appTakePendingRoute, appUpdateTray, bridgeListAgents, isTauriDesktop, onDesktopEvent } from './shared/desktop-bridge';
import { AlertHistory, approvalAlerts, messageAlert } from './features/desktop/notifications';
import { DesktopUpdate } from './features/desktop/DesktopUpdate';
import { markDesktopOnboardingDone, readDesktopOnboardingStatus } from './features/desktop/cli-runtime-options';
import { useBubaiAuth } from './features/auth/AuthGate';
import { ProfileButton } from './features/auth/ProfileButton';
import { NavigationItem } from './design-system/ui/NavigationItem';
import { Panel } from './design-system/ui/Panel';
import { PanelHeader } from './design-system/ui/PanelHeader';
import { Avatar } from './design-system/ui/Avatar';
import { Badge } from './design-system/ui/Badge';
import { CountBadge } from './design-system/ui/CountBadge';
import { Button } from './design-system/ui/Button';
import { IconButton } from './design-system/ui/IconButton';
import { EmptyState } from './design-system/ui/EmptyState';
import { Input } from './design-system/ui/Input';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChatsCircleIcon,
  RobotIcon,
  ArchiveIcon,
  ArchiveOffIcon,
  BellIcon,
  BellSlashIcon,
  ChatCircleIcon,
  ClockIcon,
  DotsThreeIcon,
  GearIcon,
  HashIcon,
  LinkIcon,
  FolderSimpleIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  SidebarIcon,
  SignOutIcon,
  SparklesIcon,
  TrashIcon,
  XIcon,
} from './design-system/icons/index';

const loadActivityPanel = () =>
  import('./features/activity/ActivityPanel').then((mod) => ({ default: mod.ActivityPanel }));
const loadAgentsPage = () =>
  import('./features/agent-profile/AgentsPage').then((mod) => ({ default: mod.AgentsPage }));
const loadWorkshopPage = () =>
  import('./features/workshop/WorkshopPage').then((mod) => ({ default: mod.WorkshopPage }));

const ActivityPanel = lazy(loadActivityPanel);
const AgentProfilePanel = lazy(() =>
  import('./features/agent-profile/AgentProfilePanel').then((mod) => ({
    default: mod.AgentProfilePanel,
  })),
);
const AgentsPage = lazy(loadAgentsPage);
const WorkshopPage = lazy(loadWorkshopPage);
const ChannelSchedulesPanel = lazy(() =>
  import('./features/channel-navigation/ChannelSchedules').then((mod) => ({
    default: mod.ChannelSchedulesPanel,
  })),
);
const DmMembersDialog = lazy(() =>
  import('./features/channel-navigation/DmMembersDialog').then((mod) => ({
    default: mod.DmMembersDialog,
  })),
);
const TerminalPane = lazy(() =>
  import('./features/terminal/TerminalPane').then((mod) => ({ default: mod.TerminalPane })),
);
const BuzzMediaViewer = lazy(() =>
  import('./features/messages/BuzzMediaViewer').then((mod) => ({ default: mod.BuzzMediaViewer })),
);
const LazyBuzzPageSearch = lazy(() =>
  import('./features/search/BuzzPageSearch').then((mod) => ({ default: mod.BuzzPageSearch })),
);
const NotificationSettingsDialog = lazy(() =>
  import('./features/settings/NotificationSettingsDialog').then((mod) => ({
    default: mod.NotificationSettingsDialog,
  })),
);
const DesktopOnboardingWizard = lazy(() =>
  import('./features/desktop/DesktopOnboardingWizard').then((mod) => ({
    default: mod.DesktopOnboardingWizard,
  })),
);
const ProfileSettingsDialog = lazy(() =>
  import('./features/auth/AuthDialogs').then((mod) => ({ default: mod.ProfileSettingsDialog })),
);
const CommunityMembersDialog = lazy(() =>
  import('./features/auth/AuthDialogs').then((mod) => ({ default: mod.CommunityMembersDialog })),
);
const CreateCommunityDialog = lazy(() =>
  import('./features/auth/AuthDialogs').then((mod) => ({ default: mod.CreateCommunityDialog })),
);

type PendingSearchAction =
  | { kind: 'global'; initialQuery?: string }
  | { kind: 'channel'; channelId: string; initialQuery?: string };

function DeferredBuzzPageSearch(props: BuzzPageSearchProps & { searchRef?: Ref<BuzzPageSearchHandle> }) {
  const { searchRef, activeChannelId } = props;
  const { t } = useTranslation('chat');
  const [loaded, setLoaded] = useState(false);
  const innerRef = useRef<BuzzPageSearchHandle | null>(null);
  const pendingActionRef = useRef<PendingSearchAction | null>(null);
  const apple =
    typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
  const shortcutHint = apple ? '⌘K' : 'Ctrl+K';

  const triggerAction = useCallback((action: PendingSearchAction) => {
    if (innerRef.current) {
      if (action.kind === 'channel') {
        innerRef.current.openChannel(action.channelId, action.initialQuery);
      } else {
        innerRef.current.openGlobal(action.initialQuery);
      }
      return;
    }
    pendingActionRef.current = action;
    setLoaded(true);
  }, []);

  useImperativeHandle(
    searchRef,
    () => ({
      openGlobal(initialQuery?: string) {
        triggerAction({ kind: 'global', initialQuery });
      },
      openChannel(channelId: string, initialQuery?: string) {
        triggerAction({ kind: 'channel', channelId, initialQuery });
      },
    }),
    [triggerAction],
  );

  useEffect(() => {
    if (loaded) return;
    const onShortcut = (event: KeyboardEvent) => {
      const modifier = apple
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (
        !modifier ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.defaultPrevented
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key !== 'k' && (key !== 'f' || !activeChannelId)) return;
      if (activeModal(document)) return;
      event.preventDefault();
      if (!event.repeat) {
        triggerAction(
          key === 'f' ? { kind: 'channel', channelId: activeChannelId } : { kind: 'global' },
        );
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [activeChannelId, apple, loaded, triggerAction]);

  const handleInnerRef = useCallback((handle: BuzzPageSearchHandle | null) => {
    innerRef.current = handle;
    if (handle && pendingActionRef.current) {
      const action = pendingActionRef.current;
      pendingActionRef.current = null;
      if (action.kind === 'channel') {
        handle.openChannel(action.channelId, action.initialQuery);
      } else {
        handle.openGlobal(action.initialQuery);
      }
    }
  }, []);

  const compactTrigger = (
    <div className="shell-menu-search-compact">
      <button
        type="button"
        className="shell-search-icon-button"
        aria-label={t('chat:search.triggerLabel', 'Search BubAI')}
        aria-haspopup="dialog"
        aria-expanded={false}
        title={t('chat:search.triggerTitle', 'Search ({shortcut})', { shortcut: shortcutHint })}
        onClick={() => triggerAction({ kind: 'global' })}
      >
        <MagnifyingGlassIcon size={16} aria-hidden="true" />
      </button>
    </div>
  );

  if (!loaded) {
    return compactTrigger;
  }

  return (
    <Suspense fallback={compactTrigger}>
      <LazyBuzzPageSearch {...props} searchRef={handleInnerRef} />
    </Suspense>
  );
}

interface Channel {
  id: string;
  name: string;
  topic: string;
  kind?: 'channel' | 'dm';
  replyMode?: string;
  maxAgentMentionHops?: number | null;
  archived?: boolean;
  autoTitleStatus?: ChannelAutoTitleStatus;
  createdByUserId?: string;
  dmKey?: string;
  memberIds?: string[];
  unreadCount: number;
  threadUnreadCount?: number;
  mentionCount?: number;
  lastReadAt?: number;
  firstUnreadMessageId?: string;
  muted?: boolean;
  markedUnread?: boolean;
  starred?: boolean;
  groupId?: string;
  createdAt: number;
}

type ChannelUnreadSummary = Pick<Channel, 'id' | 'unreadCount' | 'threadUnreadCount' | 'mentionCount' | 'markedUnread' | 'lastReadAt' | 'firstUnreadMessageId'>;

function sameUnreadState(a: ChannelUnreadSummary | undefined, b: ChannelUnreadSummary | undefined) {
  return !!a && !!b && a.unreadCount === b.unreadCount && a.threadUnreadCount === b.threadUnreadCount &&
    a.mentionCount === b.mentionCount && a.markedUnread === b.markedUnread && a.lastReadAt === b.lastReadAt &&
    a.firstUnreadMessageId === b.firstUnreadMessageId;
}

type ChannelMetaUpdate = Omit<
  Channel,
  'unreadCount' | 'threadUnreadCount' | 'mentionCount' | 'markedUnread' | 'lastReadAt' | 'firstUnreadMessageId'
>;

function stripChannelUnreadFields(channel: Channel): ChannelMetaUpdate {
  const meta: Partial<Channel> = { ...channel };
  delete meta.unreadCount;
  delete meta.threadUnreadCount;
  delete meta.mentionCount;
  delete meta.markedUnread;
  delete meta.lastReadAt;
  delete meta.firstUnreadMessageId;
  return meta as ChannelMetaUpdate;
}

interface BotmuxSession {
  sessionId: string;
  larkAppId?: string;
  botName?: string;
  cliId?: string;
  state?: string;
  status?: string;
  title?: string;
  workingDir?: string;
}

interface BotmuxStatus {
  endpoint: string;
  connected: boolean;
  authenticated: boolean;
  detail: string;
}

const SERVER_HTTP = AUTH_SERVER_HTTP;
const SERVER_WS = SERVER_HTTP.replace(/^http/, 'ws') + '/ws';
const MESSAGE_SEND_TIMEOUT_MS = 10_000;
const MESSAGE_CONFIRMATION_LOOKUP_TIMEOUT_MS = 8_000;
const MESSAGE_CONFIRMATION_RECHECK_DELAYS_MS = [500, 1_500, 4_000, 10_000];
const THREAD_REPLY_PREVIEW_LIMIT = 5;
const DESKTOP_NOTIFICATIONS_KEY = 'bubai.desktopNotifications';

interface PendingMessageSend {
  finish: (status?: OutboxStatus, error?: string) => void;
  checkDelivery: () => Promise<void>;
}

class ChannelAccessError extends Error {}

function insertCreatedMessage(rows: Message[], message: Message): Message[] {
  if (rows.some((row) => row.id === message.id)) return rows;
  const next = rows.findIndex((row) => row.createdAt > message.createdAt);
  return next === -1 ? [...rows, message] : [...rows.slice(0, next), message, ...rows.slice(next)];
}

function matchesOutgoingMessage(entry: OutboxMessage, row: Message, senderId: string) {
  return row.id === entry.messageId && row.channelId === entry.channelId &&
    row.threadId === entry.threadId && row.replyToId === entry.replyToId &&
    row.senderRole === 'human' && row.senderId === senderId;
}

function withOutgoingMessages(
  rows: readonly Message[],
  outgoing: readonly OutboxMessage[],
  senderId: string,
  channelId: string,
  threadId?: string,
): readonly Message[] {
  const pending = outgoing.filter((entry) => entry.channelId === channelId && entry.threadId === threadId);
  if (!pending.length) return rows;
  const known = new Set(rows.map((row) => row.id));
  const local = pending.filter((entry) => !known.has(entry.messageId)).map((entry): Message => ({
    id: entry.messageId,
    channelId: entry.channelId,
    threadId: entry.threadId,
    replyToId: entry.replyToId,
    senderId,
    senderRole: 'human',
    content: entry.content,
    createdAt: entry.createdAt,
    attachments: entry.attachments,
    delivery: entry.status,
    deliveryError: entry.error,
  }));
  return local.length ? [...rows, ...local].sort((a, b) => a.createdAt - b.createdAt) : rows;
}

async function fetchMessagePage(
  channelId: string,
  signal: AbortSignal,
  cursor?: Pick<HistoryPage, 'nextCursor' | 'nextCursorId'>,
  limit = 50,
  userId?: string,
): Promise<HistoryPage> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (userId) query.set('userId', userId);
  if (cursor?.nextCursor != null) {
    query.set('before', String(cursor.nextCursor));
    if (cursor.nextCursorId) query.set('beforeId', cursor.nextCursorId);
  }
  const response = await apiFetch(
    `${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/messages?${query}`,
    { signal },
  );
  if (response.status === 403 || response.status === 404) throw new ChannelAccessError();
  if (!response.ok) throw new Error('Could not load channel messages');
  return (await response.json()) as HistoryPage;
}

function ConversationSurface({
  activeChannel,
  historyView,
  messages,
  participants,
  channelMembers,
  channelMembersState,
  currentUserId,
  hasMore,
  loadingMore,
  onLoadOlder,
  activeThreadRootId,
  threadRoot,
  threadReplies,
  threadQuotedMessages,
  resolvingReplyIds,
  threadLoading,
  threadError,
  onRetryLoadThread,
  timelineFocus,
  replyFocus,
  unreadSince,
  typingLabels,
  editingMessageId,
  editingDraft,
  onEditingDraftChange,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onDelete,
  onTogglePin,
  onToggleReaction,
  onOpenThread,
  onOpenReply,
  onCloseThread,
  onOpenTerminal,
  onOpenMedia,
  onOpenAgentProfile,
  onUploadFile,
  onSendMessage,
  onRetryDelivery,
  onRetryAgentTurn,
  onContinueMentionRelay,
  onFetchRawThread,
  onSendThreadReply, approvalActions,
  onTyping,
  onUnarchiveChannel,
  onOpenChannelSettings,
  composerFocusTarget,
}: {
  activeChannel: Channel | undefined;
  historyView: Pick<BuzzChannelTimelineProps,
    'readingState' | 'historyStatus' | 'hasHistoryPage' | 'gapBeforeId' | 'readTrackingEnabled' | 'onRetryHistory' | 'onVisibleMessages' | 'firstUnreadMessageId'>;
  messages: readonly Message[];
  participants: readonly Participant[];
  channelMembers: readonly ChannelMember[];
  channelMembersState: ChannelMembersState;
  currentUserId: string;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadOlder: () => void;
  activeThreadRootId: string | null;
  threadRoot: Message | null;
  threadReplies: readonly Message[];
  threadQuotedMessages?: readonly Message[];
  resolvingReplyIds?: ReadonlySet<string>;
  threadLoading: boolean;
  threadError: string | null;
  onRetryLoadThread: () => void;
  timelineFocus?: MessageFocus;
  replyFocus?: MessageFocus;
  unreadSince?: number | null;
  typingLabels?: readonly string[];
  editingMessageId: string | null;
  editingDraft: string;
  onEditingDraftChange: (v: string) => void;
  onStartEdit: (msg: Message) => void;
  onSaveEdit: (id: string) => void;
  onCancelEdit: () => void;
  onDelete: (id: string) => void;
  onTogglePin: (msg: Message) => void;
  onToggleReaction: (id: string, emoji: string) => void;
  onOpenThread: (id: string, compose?: boolean) => void;
  onOpenReply: (message: Message) => void;
  onCloseThread: () => void;
  onOpenTerminal: (sessionId: string) => void;
  onOpenMedia: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
  onOpenAgentProfile: (agentId: string) => void;
  onUploadFile: (file: File) => Promise<UploadedAttachment | null>;
  onSendMessage: (
    content: string,
    attachments: UploadedAttachment[],
    messageId: string,
    mentions?: MessageMention[],
  ) => Promise<boolean | void>;
  onRetryDelivery: (messageId: string) => void;
  onRetryAgentTurn: (messageId: string) => Promise<void>;
  onContinueMentionRelay: (messageId: string) => Promise<void>;
  onFetchRawThread?: BuzzChannelTimelineProps['onFetchRawThread'];
  onSendThreadReply: (
    content: string,
    attachments: UploadedAttachment[],
    messageId: string,
    replyToId?: string,
    share?: boolean,
    mentions?: MessageMention[],
  ) => Promise<boolean | void>;
  approvalActions?: (reply: Message) => React.ReactNode;
  onTyping?: () => void;
  onUnarchiveChannel?: (channel: Channel) => void;
  onOpenChannelSettings?: (channel: Channel, trigger?: HTMLElement | null) => void;
  composerFocusTarget?: { channelId: string; nonce: number } | null;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const [compose, setCompose] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const previousRoot = useRef(activeThreadRootId);
  useEffect(() => {
    if (previousRoot.current && !activeThreadRootId) {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      setCompose(false);
    }
    previousRoot.current = activeThreadRootId;
  }, [activeThreadRootId]);
  const dockRef = useComposerDockRef();
  const composerRef = useRef<ProseMirrorComposerHandle | null>(null);
  const lastHandledFocusNonceRef = useRef(0);

  const channelMemberIds = useMemo(() => {
    const ids = new Set<string>();
    if (channelMembersState === 'ready') {
      for (const m of channelMembers) {
        if (m.userId) ids.add(m.userId);
        if (m.agentId) ids.add(m.agentId);
      }
      return ids;
    }
    if (activeChannel?.memberIds) {
      for (const id of activeChannel.memberIds) {
        if (id) ids.add(id);
      }
    }
    return ids;
  }, [channelMembers, channelMembersState, activeChannel?.memberIds]);

  const effectiveMembersState: ChannelMembersState =
    channelMembersState === 'ready' || activeChannel?.memberIds !== undefined
      ? 'ready'
      : channelMembersState;

  const channelMentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        participants,
        currentUserId,
        channelKind: activeChannel?.kind,
        dmKey: activeChannel?.dmKey,
        channelMemberIds: effectiveMembersState === 'ready' ? channelMemberIds : undefined,
        channelMembersState: effectiveMembersState,
        channelMessages: messages,
      }),
    [
      participants,
      currentUserId,
      activeChannel?.kind,
      activeChannel?.dmKey,
      channelMemberIds,
      effectiveMembersState,
      messages,
    ],
  );

  const threadMentionCandidates = useMemo(() => {
    const threadMsgs = threadRoot ? [threadRoot, ...threadReplies] : threadReplies;
    return buildMentionCandidates({
      participants,
      currentUserId,
      channelKind: activeChannel?.kind,
      dmKey: activeChannel?.dmKey,
      channelMemberIds: effectiveMembersState === 'ready' ? channelMemberIds : undefined,
      channelMembersState: effectiveMembersState,
      channelMessages: messages,
      threadMessages: threadMsgs,
    });
  }, [
    participants,
    currentUserId,
    activeChannel?.kind,
    activeChannel?.dmKey,
    channelMemberIds,
    effectiveMembersState,
    messages,
    threadRoot,
    threadReplies,
  ]);
  const isArchived = Boolean(activeChannel?.archived);
  const isUntitled = isUntitledChannel(activeChannel);
  const canManageActiveChannel = Boolean(
    activeChannel &&
      activeChannel.kind !== 'dm' &&
      (!activeChannel.createdByUserId || activeChannel.createdByUserId === currentUserId),
  );
  const canUnarchive = Boolean(
    activeChannel &&
      isArchived &&
      (!activeChannel.createdByUserId || activeChannel.createdByUserId === currentUserId),
  );

  useEffect(() => {
    if (
      !composerFocusTarget ||
      composerFocusTarget.nonce === lastHandledFocusNonceRef.current ||
      !activeChannel ||
      activeChannel.id !== composerFocusTarget.channelId ||
      isArchived
    ) {
      return;
    }
    lastHandledFocusNonceRef.current = composerFocusTarget.nonce;
    const raf = requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [composerFocusTarget, activeChannel, isArchived]);

  return (
    <div className={messageStyles.conversationSplit} data-topic-open={activeThreadRootId || undefined}>
    <div className={messageStyles.thread} style={{ flex: 1 }}>
      <BuzzChannelTimeline
        {...historyView}
        channelId={activeChannel?.id || ''}
        messages={messages}
        participants={participants}
        currentUserId={currentUserId}
        serverHttp={SERVER_HTTP}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadOlder={onLoadOlder}
        activeThreadRootId={activeThreadRootId}
        messageFocus={timelineFocus}
        unreadSince={unreadSince}
        editingMessageId={editingMessageId}
        editingDraft={editingDraft}
        onEditingDraftChange={onEditingDraftChange}
        onStartEdit={onStartEdit}
        onSaveEdit={onSaveEdit}
        onCancelEdit={onCancelEdit}
        onDelete={onDelete}
        onTogglePin={onTogglePin}
        onToggleReaction={onToggleReaction}
        onRetryDelivery={onRetryDelivery}
        onRetryAgentTurn={onRetryAgentTurn}
        onContinueMentionRelay={onContinueMentionRelay}
        onFetchRawThread={onFetchRawThread}
        onOpenThread={(id, write) => {
          opener.current = document.activeElement as HTMLElement;
          setCompose(Boolean(write));
          onOpenThread(id, write);
        }}
        onOpenReply={onOpenReply}
        onOpenTerminal={onOpenTerminal}
        onOpenMedia={onOpenMedia}
        onOpenAgentProfile={onOpenAgentProfile}
        onMentionParticipant={(p) => composerRef.current?.insertMention(p)}
        emptyState={
          <div
            className={messageStyles.channelWelcome}
            data-testid={isUntitled ? 'untitled-channel-welcome' : undefined}
          >
            <span className={messageStyles.welcomeIcon} aria-hidden="true">
              <SparklesIcon size={22} />
            </span>
            <h2 className={messageStyles.welcomeTitle}>
              {activeChannel
                ? getChannelDisplayTitle(activeChannel, t)
                : `#${t('chat:channel.fallbackName', 'channel')}`}
            </h2>
            <p className={messageStyles.welcomeSub}>
              {activeChannel?.kind === 'dm'
                ? t(
                    'chat:channel.dmWelcome',
                    'Direct message: send a message directly to collaborate with this agent in real time (no @ needed).',
                  )
                : isUntitled
                  ? t(
                      'chat:channel.untitledWelcome',
                      'Start chatting and the title will summarize automatically from your first message — or rename it anytime.',
                    )
                  : activeChannel?.topic ||
                    t(
                      'chat:channel.channelWelcome',
                      'Type @ to summon local or cloud agents to collaborate on tasks, with file and image context.',
                    )}
            </p>
            {isUntitled && activeChannel && canManageActiveChannel && onOpenChannelSettings && (
              <div className={messageStyles.welcomeActions}>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="untitled-rename-button"
                  onClick={(e) => onOpenChannelSettings(activeChannel, e.currentTarget)}
                >
                  <PencilSimpleIcon size={14} aria-hidden="true" />
                  {t('chat:channel.renameNow', 'Rename channel')}
                </Button>
              </div>
            )}
          </div>
        }
      />

      {isArchived && activeChannel && (
        <div
          data-archived-banner="true"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            margin: '0 16px 8px',
            padding: '8px 12px',
            borderRadius: 'var(--radius-md, 8px)',
            border: '1px solid var(--border-standard)',
            background: 'var(--surface-inset-subtle)',
          }}
        >
          <span className="text-caption text-secondary">
            This channel is archived. Messages are read-only.
          </span>
          {canUnarchive && onUnarchiveChannel && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => onUnarchiveChannel(activeChannel)}
            >
              <ArchiveOffIcon size={13} aria-hidden="true" />
              Unarchive
            </Button>
          )}
        </div>
      )}

      {typingLabels && typingLabels.length > 0 && (
        <div
          data-typing-indicator="true"
          role="status"
          aria-live="polite"
          className="text-caption text-subtle"
          style={{ padding: '2px 24px 4px', minHeight: 20 }}
        >
          {typingLabels.length === 1
            ? `${typingLabels[0]} is typing…`
            : `${typingLabels.join(', ')} are typing…`}
        </div>
      )}

      <ProseMirrorComposer
        dockRef={dockRef}
        composerRef={composerRef}
        draftScope={JSON.stringify([currentUserId, activeChannel?.id])}
        candidates={channelMentionCandidates}
        disabled={!activeChannel || isArchived}
        serverHttp={SERVER_HTTP}
        onUploadFile={onUploadFile}
        onTyping={onTyping}
        onSend={onSendMessage}
        isMessageAccepted={(id) => messages.some((row) =>
          row.id === id && row.channelId === activeChannel?.id && !row.threadId &&
          row.senderRole === 'human' && row.senderId === currentUserId
        )}
        placeholder={
          isArchived
            ? t('chat:channel.archivedReadOnly', 'This channel is archived and read-only.')
            : activeChannel?.kind === 'dm'
              ? t('chat:composer.placeholderDm', 'Message directly...')
              : isUntitled
                ? t(
                    'chat:composer.placeholderUntitled',
                    'Start chatting — title updates automatically…',
                  )
                : activeChannel
                  ? t('chat:composer.placeholder', 'Message {target}', {
                      target: getChannelDisplayTitle(activeChannel, t),
                    })
                  : t('chat:channel.selectChannel', 'Select a channel')
        }
      />

    </div>
      <BuzzInlineThreadSheet
        key={activeThreadRootId}
        channelName={activeChannel ? getChannelDisplayTitle(activeChannel, t) : ''}
        compose={compose}
        approvalActions={approvalActions}
        open={Boolean(activeThreadRootId)}
        root={threadRoot}
        replies={threadReplies}
        channelMessages={messages}
        quotedMessages={threadQuotedMessages}
        resolvingReplyIds={resolvingReplyIds}
        loading={threadLoading}
        loadError={threadError}
        onRetryLoad={onRetryLoadThread}
        onJumpToMessage={onOpenReply}
        messageFocus={replyFocus}
        participants={participants}
        mentionCandidates={threadMentionCandidates}
        currentUserId={currentUserId}
        serverHttp={SERVER_HTTP}
        editingMessageId={editingMessageId}
        editingDraft={editingDraft}
        onEditingDraftChange={onEditingDraftChange}
        onStartEdit={onStartEdit}
        onSaveEdit={onSaveEdit}
        onCancelEdit={onCancelEdit}
        onDelete={onDelete}
        onTogglePin={onTogglePin}
        onToggleReaction={onToggleReaction}
        onOpenTerminal={onOpenTerminal}
        onOpenMedia={onOpenMedia}
        onOpenAgentProfile={onOpenAgentProfile}
        onUploadFile={onUploadFile}
        onSendReply={onSendThreadReply}
        onRetryDelivery={onRetryDelivery}
        onRetryAgentTurn={onRetryAgentTurn}
        onContinueMentionRelay={onContinueMentionRelay}
        onFetchRawThread={onFetchRawThread}
        onClose={onCloseThread}
      />
    </div>
  );
}

export default function App() {
  const auth = useBubaiAuth();
  return <Workspace key={JSON.stringify([auth.user?.id, auth.activeOrganizationId])} />;
}

const isNarrowShell = () => window.matchMedia('(max-width: 650px)').matches;
function subscribeNarrowShell(notify: () => void) {
  const query = window.matchMedia('(max-width: 650px)');
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}

function Workspace() {
  // Initialize Buzz appearance service (theme mode, accent color, bubble contrast / vibe level)
  const appearanceSnapshot = useAppearance();
  const { t } = useTranslation(['common', 'chat', 'agents', 'settings', 'desktop']);
  const notify = useToastNotification();
  const { locale: activeLocale } = useLocale();
  const auth = useBubaiAuth();
  const tracedApiFetch = useMemo(
    () => createTracedFetch(SERVER_HTTP, apiFetch),
    [],
  );
  const bubaiClient = useMemo(
    () => new BubaiClient({ baseUrl: SERVER_HTTP, locale: activeLocale, fetchImpl: tracedApiFetch }),
    [tracedApiFetch],
  );
  useEffect(() => {
    bubaiClient.setLocale(activeLocale);
  }, [bubaiClient, activeLocale]);
  useEffect(
    () =>
      registerServerLocaleSync(
        auth.user
          ? async (nextLocale) => {
              await bubaiClient.updateProfilePreferences({ locale: nextLocale });
            }
          : null,
      ),
    [auth.user, bubaiClient],
  );
  const [showProfileSettings, setShowProfileSettings] = useState(false);
  const [profileSettingsMounted, setProfileSettingsMounted] = useState(false);
  const [showCommunityMembers, setShowCommunityMembers] = useState(false);
  const [communityMembersMounted, setCommunityMembersMounted] = useState(false);
  const [showCreateCommunity, setShowCreateCommunity] = useState(false);
  const [createCommunityMounted, setCreateCommunityMounted] = useState(false);

  const [channels, setChannels] = useState<Channel[]>([]);
  const [sidebarGroups, setSidebarGroups] = useState<SidebarGroup[]>([]);
  const [showArchivedChannels, setShowArchivedChannels] = useState(false);
  const [newConversation, setNewConversation] = useState<'dm' | null>(null);
  const [channelLifecycleDialog, setChannelLifecycleDialog] = useState<{
    action: 'archive' | 'delete' | 'leave';
    channel: Channel;
  } | null>(null);
  const [channelLifecyclePending, setChannelLifecyclePending] = useState(false);
  const [createGroupTarget, setCreateGroupTarget] = useState<Channel | 'empty' | null>(null);
  const [newGroupName, setNewGroupName] = useState('');
  const [creatingGroupPending, setCreatingGroupPending] = useState(false);
  const [renameGroupTarget, setRenameGroupTarget] = useState<SidebarGroup | null>(null);
  const [renameGroupName, setRenameGroupName] = useState('');
  const [renamingGroupPending, setRenamingGroupPending] = useState(false);
  const [channelSettingsTarget, setChannelSettingsTarget] = useState<Channel | null>(null);
  const [channelSettingsOpen, setChannelSettingsOpen] = useState(false);
  const channelSettingsTriggerRef = useRef<HTMLElement | null>(null);
  const settingsNameInputRef = useRef<HTMLInputElement | null>(null);
  const [settingsName, setSettingsName] = useState('');
  const [settingsTopic, setSettingsTopic] = useState('');
  const [settingsReplyMode, setSettingsReplyMode] = useState('follow_source');
  const [settingsMaxAgentMentionHops, setSettingsMaxAgentMentionHops] = useState('default');
  const [settingsPending, setSettingsPending] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [unreadDivider, setUnreadDivider] = useState<{ channelId: string; since?: number; firstUnreadMessageId?: string | null } | null>(null);
  const [typingByChannel, setTypingByChannel] = useState<Record<string, Record<string, number>>>({});
  const [runningMessageChannelMap, setRunningMessageChannelMap] = useState<Record<string, string>>({});
  const [activeWorkingTurns, setActiveWorkingTurns] = useState<Record<string, ActiveWorkingTurn>>({});
  const [deleteMessageTarget, setDeleteMessageTarget] = useState<Message | null>(null);
  const [deleteMessagePending, setDeleteMessagePending] = useState(false);
  const [mentionInviteDialog, setMentionInviteDialog] = useState<{
    channelId: string;
    channelName: string;
    isUntitled: boolean;
    agents: Participant[];
    resolve: (decision: 'invite' | 'send-only' | 'cancel') => void;
  } | null>(null);
  const [mentionInvitePending, setMentionInvitePending] = useState(false);
  const [mentionInviteError, setMentionInviteError] = useState<string | null>(null);
  const mentionInvitePrimaryButtonRef = useRef<HTMLButtonElement | null>(null);
  const [desktopNotifications, setDesktopNotifications] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DESKTOP_NOTIFICATIONS_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const desktopNotificationsRef = useRef(desktopNotifications);
  desktopNotificationsRef.current = desktopNotifications;
  const desktopAlertHistory = useRef(new AlertHistory());
  const [showSettings, setShowSettings] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);
  useEffect(() => { if (showSettings) setSettingsMounted(true); }, [showSettings]);
  useEffect(() => { if (showProfileSettings) setProfileSettingsMounted(true); }, [showProfileSettings]);
  useEffect(() => { if (showCommunityMembers) setCommunityMembersMounted(true); }, [showCommunityMembers]);
  useEffect(() => { if (showCreateCommunity) setCreateCommunityMounted(true); }, [showCreateCommunity]);
  const [desktopAgentSetup, setDesktopAgentSetup] = useState<'onboarding' | 'new-agent' | null>(null);
  const desktopOnboardingCheckedRef = useRef<string | null>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const pageSearchRef = useRef<BuzzPageSearchHandle | null>(null);
  const lastTypingSentRef = useRef(0);
  const [participants, setParticipants] = useState<Participant[]>([]);
  // A running card and its completion describe a single unread root.
  const liveUnreadRoots = useRef(new Map<string, { channelId: string; activityAt: number }>());
  // A running thread card and its completion describe a single unread thread reply.
  const liveUnreadThreadReplies = useRef(new Map<string, { channelId: string; threadId: string }>());
  const refreshUnreadRef = useRef<((channelId: string) => void) | null>(null);
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  const participantsRef = useRef(participants);
  participantsRef.current = participants;
  const [sessions, setSessions] = useState<BotmuxSession[]>([]);
  const [asks, setAsks] = useState<BotmuxPendingAsk[]>([]);
  const [answeringAsks, setAnsweringAsks] = useState<Set<string>>(() => new Set());
  const [wsConnected, setWsConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);

  const [activeChannelId, setActiveChannelId] = useState<string>('');
  const currentUserId = auth.user?.id || (auth.authRequired ? '' : 'u-owner');
  const workspaceId = auth.activeOrganizationId || '@instance';

  useEffect(() => {
    if (!isTauriDesktop()) return;
    const pending = approvalAlerts(asks, sessions, currentUserId, new Set(channels.map(channel => channel.id)));
    void appUpdateTray({
      connectionState: wsConnected ? 'connected' : 'disconnected',
      onlineAgents: participants.filter(p => p.role === 'agent' && p.status === 'online' && !p.archived).length,
      pendingAsks: pending.length,
      approvalRoute: pending[0]?.route,
    }).catch(error => console.warn('[Desktop] Could not update tray', error));
    for (const alert of pending) {
      if (!desktopAlertHistory.current.take(`ask:${alert.id}`)) continue;
      if (desktopNotifications && (document.hidden || !document.hasFocus()))
        void appNotify(alert).catch(error => console.warn('[Desktop] Could not show approval alert', error));
    }
  }, [asks, sessions, currentUserId, channels, participants, wsConnected, desktopNotifications]);
  const outboxScope = JSON.stringify([SERVER_HTTP, currentUserId, workspaceId]);
  const workshopEnabled = useWorkshopEnabled();
  const shellHistory = useWorkspaceHistory();
  const { page: rawPage, visit } = shellHistory;
  const page: WorkspacePage = rawPage === 'workshop' && !workshopEnabled ? 'messages' : rawPage;
  const [sidebarReady, setSidebarReady] = useState(false);
  const showSidebar = page !== 'agents' && page !== 'workshop';
  const messagesActive = page === 'messages';
  const messagesActiveRef = useRef(messagesActive);
  messagesActiveRef.current = messagesActive;
  const showActivityPanel = page === 'activity';

  const preloadAgents = useCallback(() => {
    void loadAgentsPage().catch(() => {});
  }, []);
  const preloadActivity = useCallback(() => {
    void loadActivityPanel().catch(() => {});
  }, []);
  const preloadWorkshop = useCallback(() => {
    void loadWorkshopPage().catch(() => {});
    if (workshopEnabled) {
      void prefetchWorkshopSnapshot(SERVER_HTTP, auth.activeOrganizationId ?? null).catch(() => {});
    }
  }, [workshopEnabled, auth.activeOrganizationId]);

  useEffect(() => {
    if (!sidebarReady) return;
    const warm = () => {
      void loadAgentsPage().catch(() => {});
      void loadActivityPanel().catch(() => {});
      if (workshopEnabled) {
        void loadWorkshopPage().catch(() => {});
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(warm, { timeout: 1200 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(warm, 1200);
    return () => window.clearTimeout(timer);
  }, [sidebarReady, workshopEnabled]);
  const [activityUnreadOnly, setActivityUnreadOnly] = useState(false);
  const unreadActivity = useActivityFeed(SERVER_HTTP, currentUserId, false, {
    enabled: sidebarReady || showActivityPanel,
    defer: !showActivityPanel,
  });
  const recentActivity = useActivityFeed(SERVER_HTTP, showActivityPanel && !activityUnreadOnly ? currentUserId : '', true);
  const activityFeed = activityUnreadOnly ? unreadActivity : recentActivity;
  const invalidateActivity = useCallback(() => {
    unreadActivity.invalidate();
    recentActivity.invalidate();
  }, [unreadActivity.invalidate, recentActivity.invalidate]);
  useEffect(() => {
    if (showActivityPanel) unreadActivity.refresh();
  }, [showActivityPanel, unreadActivity.refresh]);

  const sectionView = useConversationSections(outboxScope);
  const [outbox] = useState(() => new MessageOutbox(outboxScope));
  const outgoing = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
  useEffect(() => {
    const userId = auth.user?.id;
    if (!isTauriDesktop() || !userId || !sidebarReady) return;
    const scope = `${SERVER_HTTP}::${userId}`;
    if (desktopOnboardingCheckedRef.current === scope) return;
    const status = readDesktopOnboardingStatus(SERVER_HTTP, userId);
    let active = true;
    const openOnboarding = () => {
      if (!active) return;
      desktopOnboardingCheckedRef.current = scope;
      setDesktopAgentSetup(current => current ?? 'onboarding');
    };
    if (status === 'done') {
      desktopOnboardingCheckedRef.current = scope;
    } else if (status === 'legacy') {
      // The old import-only wizard also wrote this marker when there was nothing to import.
      void syncDesktopBridgeSession(userId).catch(() => {}).then(bridgeListAgents).then(localAgents => {
        if (!active) return;
        if (localAgents.length) {
          desktopOnboardingCheckedRef.current = scope;
          markDesktopOnboardingDone(SERVER_HTTP, userId);
        } else {
          openOnboarding();
        }
      }).catch(openOnboarding);
    } else {
      openOnboarding();
    }
    return () => { active = false; };
  }, [auth.user?.id, sidebarReady]);
  const [workspaceError, setWorkspaceError] = useState('');
  const [startupAttempt, setStartupAttempt] = useState(0);
  const bootstrapFailedRef = useRef(false);
  const [resolvingLink, setResolvingLink] = useState(() => Boolean(parseWorkspaceRoute(window.location).messageId));
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;

  const [historyCache] = useState(() => new ChannelHistoryCache(
    currentUserId ? { userId: currentUserId, workspaceId } : undefined,
  ));

  useEffect(() => {
    const flush = () => { void historyCache.flush(); };
    const whenHidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', whenHidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', whenHidden);
      historyCache.dispose();
    };
  }, [historyCache]);

  const channelHistory = useMemo(() => historyCache.open(activeChannelId), [historyCache, activeChannelId]);
  const timeline = useSyncExternalStore(channelHistory.subscribe, channelHistory.snapshot);
  const { messages, hasMore, loadingMore } = timeline;
  const channelRef = useRef(activeChannelId);
  channelRef.current = activeChannelId;

  const hideChannels = useCallback((ids: Set<string>) => {
    invalidateActivity();
    setChannels(list => list.filter(channel => !ids.has(channel.id)));
    const remaining = channelsRef.current.filter(channel => !ids.has(channel.id));
    const next = remaining.find(channel => !channel.archived) || remaining[0];
    setActiveChannelId(active => ids.has(active) ? next?.id || '' : active);
    if (currentUserId && ids.has(lastChannelId(currentUserId, workspaceId))) {
      rememberChannel(currentUserId, workspaceId, '');
    }
  }, [currentUserId, workspaceId, invalidateActivity]);

  const revokeChannel = useCallback((id: string) => {
    historyCache.remove(id);
    hideChannels(new Set([id]));
  }, [historyCache, hideChannels]);

  useEffect(() => subscribeHistoryRevocations({ userId: currentUserId, workspaceId }, ids => {
    if (!ids) {
      // Another tab signed out. Reload the session before this tab can show a conversation again.
      window.location.reload();
      return;
    }
    for (const id of ids) historyCache.forget(id);
    hideChannels(new Set(ids));
  }), [currentUserId, workspaceId, historyCache, hideChannels]);

  const readPageFor = useCallback((id: string): ReadPage => async (cursor, signal) => {
    try {
      return await fetchMessagePage(id, signal, cursor, 50, currentUserId);
    } catch (error) {
      if (!signal.aborted && error instanceof ChannelAccessError) revokeChannel(id);
      throw error;
    }
  }, [currentUserId, revokeChannel]);
  const updateRows = useCallback((id: string, update: (rows: Message[]) => Message[]) => {
    historyCache.peek(id)?.mutate(update);
  }, [historyCache]);

  const [pins, setPins] = useState<Message[]>([]);
  const [showPinsPanel, setShowPinsPanel] = useState(false);
  const [showSchedulesPanel, setShowSchedulesPanel] = useState(false);
  const [scheduleRevision, setScheduleRevision] = useState(0);
  const [scheduleProgressById, setScheduleProgressById] = useState<
    Record<string, AgentProgressSnapshot>
  >({});
  const [presenceRevision, setPresenceRevision] = useState(0);
  const [activeChannelSchedulesCount, setActiveChannelSchedulesCount] = useState(0);
  const [activeChannelRunningSchedules, setActiveChannelRunningSchedules] = useState<AgentSchedule[]>([]);
  const [pinsLoading, setPinsLoading] = useState(false);
  const [pinsError, setPinsError] = useState<string | null>(null);
  const [pinsRevision, setPinsRevision] = useState(0);
  const [turnUsageState, setTurnUsageState] = useState<WorkspaceTurnUsageState | null>(null);
  const pinsButton = useRef<HTMLButtonElement>(null);

  const jumpSequence = useRef(0);
  const [jumpTarget, setJumpTarget] = useState<{ message: Message; sequence: number; openThread: boolean } | null>(null);
  const [messageFocus, setMessageFocus] = useState<{
    channelId: string;
    timeline: MessageFocus;
    reply?: MessageFocus;
  } | null>(null);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const [quotaErrorBanner, setQuotaErrorBanner] = useState<QuotaErrorState | null>(null);

  // Inline editing
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');

  // Channel members & autoReply
  const [showMembersPanel, setShowMembersPanel] = useState(false);
  const [addingDmId, setAddingDmId] = useState('');
  const [channelMembersList, setChannelMembersList] = useState<ChannelMember[]>([]);
  const [membersLoadedChannelId, setMembersLoadedChannelId] = useState('');
  const membersLoadedChannelIdRef = useRef(membersLoadedChannelId);
  membersLoadedChannelIdRef.current = membersLoadedChannelId;
  const [channelOwnerId, setChannelOwnerId] = useState<string>();
  const [membersLoading, setMembersLoading] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [membersRevision, setMembersRevision] = useState(0);
  const membersButton = useRef<HTMLButtonElement>(null);
  const channelMenuButton = useRef<HTMLButtonElement>(null);

  // Inline Thread sheet
  const [activeThreadRootId, setActiveThreadRootId] = useState<string | null>(null);
  const activeThreadRootRef = useRef(activeThreadRootId);
  activeThreadRootRef.current = activeThreadRootId;
  const [threadRoot, setThreadRoot] = useState<Message | null>(null);
  const [threadReplies, setThreadReplies] = useState<Message[]>([]);
  const [threadQuotedMessages, setThreadQuotedMessages] = useState<Message[]>([]);
  const [resolvingReplyIds, setResolvingReplyIds] = useState<ReadonlySet<string>>(() => new Set());
  const attemptedQuoteIdsRef = useRef<Set<string>>(new Set());
  const quoteAbortRef = useRef<AbortController | null>(null);
  const threadCacheRef = useRef<Map<string, { root: Message | null; replies: Message[]; quotedMessages: Message[] }>>(new Map());
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [threadRetryNonce, setThreadRetryNonce] = useState(0);

  const addCreatedMessage = useCallback((message: Message, unreadReply: boolean, viewingThread: boolean) => {
    if (!message.threadId) {
      updateRows(message.channelId, (rows) => insertCreatedMessage(rows, message));
      return;
    }
    updateRows(message.channelId, (rows) => rows.map((root) => {
      const previews = root.replyPreviews ?? [];
      if (root.id !== message.threadId || previews.some((reply) => reply.id === message.id)) return root;
      return {
        ...root,
        replyCount: (root.replyCount ?? 0) + 1,
        firstUnreadReplyId: root.firstUnreadReplyId || (unreadReply ? message.id : undefined),
        unreadReplyCount: (root.unreadReplyCount ?? 0) + (unreadReply ? 1 : 0),
        replyPreviews: [...previews, message]
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          .slice(-THREAD_REPLY_PREVIEW_LIMIT),
      };
    }));
    if (viewingThread) {
      setThreadReplies((rows) => insertCreatedMessage(rows, message));
    }
  }, [updateRows]);

  const applyPins = useCallback((nextPins: Message[]) => {
    const pinnedIds = new Set(nextPins.map((pin) => pin.id));
    const updatePin = (message: Message) => {
      const pinned = pinnedIds.has(message.id);
      return Boolean(message.pinned) === pinned ? message : { ...message, pinned };
    };
    setPins(nextPins);
    updateRows(channelRef.current, (current) => current.map(updatePin));
    setThreadRoot((current) => current && updatePin(current));
    setThreadReplies((current) => current.map(updatePin));
  }, [updateRows]);

  // In-app Media Viewer
  const [mediaViewer, setMediaViewer] = useState<MediaViewerSelection | null>(null);

  // Activity / Unreads Panel
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const isNarrow = useSyncExternalStore(subscribeNarrowShell, isNarrowShell);
  const [sidebarOpen, setSidebarOpen] = useState(() => readView(outboxScope, 'shell-sidebar-open', true));
  const navButton = useRef<HTMLButtonElement>(null);
  const navigationVisible = isNarrow ? mobileNavOpen : sidebarOpen;
  const drawerOpen = isNarrow && mobileNavOpen;
  // Agent Profile Panel (initialized from URL route `/agents/:id` if present)
  const [selectedAgentProfileId, setSelectedAgentProfileId] = useState<string | null>(() => {
    return parseWorkspaceRoute(window.location).agentId;
  });
  const [workshopRouteTarget, setWorkshopRouteTarget] = useState<{
    installationId: string | null;
    pluginId: string | null;
    botId?: string | null;
  }>(() => {
    const initial = parseWorkspaceRoute(window.location);
    return {
      installationId: initial.workshopInstallationId ?? null,
      pluginId: initial.workshopPluginId ?? null,
      botId: null,
    };
  });
  const [agentPanelDirty, setAgentPanelDirty] = useState(false);
  const [pendingAgentLeave, setPendingAgentLeave] = useState<{ proceed: () => void } | null>(null);
  const [agentPanelWidth, setAgentPanelWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('bubai:agent-panel-width'));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 680) return saved;
    } catch {
      // Ignore storage errors
    }
    return 448;
  });
  const [agentPanelResizing, setAgentPanelResizing] = useState(false);
  const [terminalReturnAgentId, setTerminalReturnAgentId] = useState<string | null>(null);
  const [terminalExpanded, setTerminalExpanded] = useState(false);

  const [creatingChannelPending, setCreatingChannelPending] = useState(false);
  const creatingChannelInFlightRef = useRef(false);
  const [composerFocusTarget, setComposerFocusTarget] = useState<{
    channelId: string;
    nonce: number;
  } | null>(null);
  const requestComposerFocus = useCallback((channelId: string) => {
    setComposerFocusTarget((prev) => ({
      channelId,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  // Botmux Web Terminal & History
  const [terminalSessionId, setTerminalSessionId] = useState<string | null>(null);
  const [terminalLink, setTerminalLink] = useState<{ sessionId: string; url: string | null } | null>(null);
  const [sessionHistory, setSessionHistory] = useState<{ sessionId: string; content: string | null } | null>(null);
  const [sessionActionBusy, setSessionActionBusy] = useState<string | null>(null);
  const activeTerminalLink = terminalLink?.sessionId === terminalSessionId ? terminalLink : null;
  const activeSessionHistory = sessionHistory?.sessionId === terminalSessionId ? sessionHistory : null;

  const wsRef = useRef<WebSocket | null>(null);
  const wsReconnectRef = useRef<(() => void) | null>(null);
  const pendingSends = useRef(new Map<string, PendingMessageSend>());
  const confirmMessageDelivery = useCallback((row: Message) => {
    if (row.senderRole !== 'human' || row.senderId !== currentUserId) return;
    const entry = outbox.get(row.id);
    if (!entry || !matchesOutgoingMessage(entry, row, currentUserId)) return;
    pendingSends.current.get(row.id)?.finish();
    outbox.confirm(row.id);
  }, [currentUserId, outbox]);

  useEffect(() => {
    if (!outgoing.length) return;
    const byId = new Map<string, Message>();
    for (const row of messages) {
      byId.set(row.id, row);
      for (const reply of row.replyPreviews ?? []) byId.set(reply.id, reply);
    }
    for (const row of threadReplies) byId.set(row.id, row);
    for (const entry of outgoing) {
      const row = byId.get(entry.messageId);
      if (row) confirmMessageDelivery(row);
    }
  }, [confirmMessageDelivery, messages, outgoing, threadReplies]);

  const ephemeralWorkingMessage = useCallback((turn: ActiveWorkingTurn): Message => ({
    id: turn.turnId,
    channelId: turn.channelId,
    threadId: turn.threadId ?? undefined,
    senderId: turn.botId,
    senderRole: 'agent',
    content: '',
    createdAt: turn.startedAt,
    updatedAt: turn.startedAt,
    card: {
      title: turn.botName,
      status: 'running',
      phase: turn.phase === 'connecting' ? 'connecting' : 'thinking',
      startedAt: turn.startedAt,
      ...(turn.progress ? { progress: turn.progress } : {}),
    },
  }), []);

  const visibleMessages = useMemo(() => {
    const base = withOutgoingMessages(messages, outgoing, currentUserId, activeChannelId);
    const existingIds = new Set(base.map((m) => m.id));
    const extras = Object.values(activeWorkingTurns)
      .filter((turn) => turn.channelId === activeChannelId && !turn.threadId && !existingIds.has(turn.turnId))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(ephemeralWorkingMessage);
    if (!extras.length) return base;
    return [...base, ...extras].sort((a, b) => a.createdAt - b.createdAt);
  }, [activeChannelId, activeWorkingTurns, currentUserId, ephemeralWorkingMessage, messages, outgoing]);

  const visibleReplies = useMemo(() => {
    const base = activeThreadRootId
      ? withOutgoingMessages(threadReplies, outgoing, currentUserId, activeChannelId, activeThreadRootId)
      : threadReplies;
    if (!activeThreadRootId) return base;
    const existingIds = new Set(base.map((m) => m.id));
    const extras = Object.values(activeWorkingTurns)
      .filter((turn) => turn.channelId === activeChannelId && turn.threadId === activeThreadRootId && !existingIds.has(turn.turnId))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(ephemeralWorkingMessage);
    if (!extras.length) return base;
    return [...base, ...extras].sort((a, b) => a.createdAt - b.createdAt);
  }, [activeChannelId, activeThreadRootId, activeWorkingTurns, currentUserId, ephemeralWorkingMessage, outgoing, threadReplies]);

  const displayMessages = useMemo(() => {
    if (!asks.length) return visibleMessages;
    let listChanged = false;
    const mapped = visibleMessages.map((root) => {
      const previews = root.replyPreviews;
      if (!previews?.length) return root;
      let previewsChanged = false;
      const nextPreviews = previews.map((reply) => {
        if (!reply.card) return reply;
        const hasPendingAsk = asks.some(
          (ask) =>
            (!ask.permissionOwnerId || isPermissionAskFor(ask, currentUserId, reply.channelId, reply.threadId)) &&
            ask.sessionId &&
            ask.larkAppId === reply.senderId &&
            (ask.sessionId === reply.id || ask.sessionId === reply.botmuxSessionId) &&
            (reply.card?.status === 'running' || reply.card?.status === 'waiting_approval'),
        );
        if (!hasPendingAsk || reply.card.status === 'waiting_approval') return reply;
        previewsChanged = true;
        return { ...reply, card: { ...reply.card, status: 'waiting_approval' as const } };
      });
      if (!previewsChanged) return root;
      listChanged = true;
      return { ...root, replyPreviews: nextPreviews };
    });
    return listChanged ? mapped : visibleMessages;
  }, [asks, currentUserId, visibleMessages]);

  const displayThreadReplies = useMemo(() => {
    if (!asks.length) return visibleReplies;
    let listChanged = false;
    const mapped = visibleReplies.map((reply) => {
      if (!reply.card) return reply;
      const hasPendingAsk = asks.some(
        (ask) =>
          (!ask.permissionOwnerId || isPermissionAskFor(ask, currentUserId, reply.channelId, reply.threadId)) &&
          ask.sessionId &&
          ask.larkAppId === reply.senderId &&
          (ask.sessionId === reply.id || ask.sessionId === reply.botmuxSessionId) &&
          (reply.card?.status === 'running' || reply.card?.status === 'waiting_approval'),
      );
      if (!hasPendingAsk || reply.card.status === 'waiting_approval') return reply;
      listChanged = true;
      return { ...reply, card: { ...reply.card, status: 'waiting_approval' as const } };
    });
    return listChanged ? mapped : visibleReplies;
  }, [asks, currentUserId, visibleReplies]);

  const contentMentionsCurrentUser = useCallback((content: string) => {
    if (!content) return false;
    if (/(?:^|[\s([{"'，。！？、])@(?:all|channel|here)(?=$|[\s)\]}"'，。！？、:：,.;!?])/i.test(content)) {
      return true;
    }
    const me = participantsRef.current.find((p) => p.id === currentUserIdRef.current);
    const cleanName = me?.name?.trim();
    if (!cleanName) return false;
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(
      `(?:^|[\\s([{"'，。！？、])@${escaped}(?=$|[\\s)\\]}"'，。！？、:：,.;!?])`,
      'i',
    ).test(content);
  }, []);

  const markChannelRead = (channelId: string, userId: string, includeThreads = false) => {
    for (const [id, root] of liveUnreadRoots.current) {
      if (root.channelId === channelId) liveUnreadRoots.current.delete(id);
    }
    if (includeThreads) {
      for (const [id, reply] of liveUnreadThreadReplies.current) {
        if (reply.channelId === channelId) liveUnreadThreadReplies.current.delete(id);
      }
    }
    setChannels((prev) =>
      prev.map((c) =>
        c.id === channelId
          ? {
              ...c,
              unreadCount: 0,
              firstUnreadMessageId: undefined,
              ...(includeThreads ? { threadUnreadCount: 0, mentionCount: 0 } : c.threadUnreadCount ? {} : { mentionCount: 0 }),
              markedUnread: false,
              lastReadAt: Date.now(),
            }
          : c,
      ),
    );
    if (includeThreads && channelRef.current === channelId) {
      updateRows(channelId, (prev) =>
        prev.map((m) => (m.unreadReplyCount ? { ...m, unreadReplyCount: 0, firstUnreadReplyId: undefined } : m)),
      );
    }
    void apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, includeThreads }),
    }).then(response => { if (response.ok) invalidateActivity(); }).catch(() => undefined)
      .finally(() => refreshUnreadRef.current?.(channelId));
  };

  const markThreadRead = useCallback((channelId: string, rootMessageId: string, userId: string) => {
    for (const [id, reply] of liveUnreadThreadReplies.current) {
      if (reply.channelId === channelId && reply.threadId === rootMessageId) {
        liveUnreadThreadReplies.current.delete(id);
      }
    }
    let clearedCount = 0;
    updateRows(channelId, (prev) =>
      prev.map((m) => {
        if (m.id !== rootMessageId || !m.unreadReplyCount) return m;
        clearedCount = m.unreadReplyCount;
        return { ...m, unreadReplyCount: 0, firstUnreadReplyId: undefined };
      }),
    );
    setChannels((prev) =>
      prev.map((c) => {
        if (c.id !== channelId || !c.threadUnreadCount) return c;
        const nextCount = Math.max(0, c.threadUnreadCount - Math.max(clearedCount, 1));
        return { ...c, threadUnreadCount: nextCount };
      }),
    );
    void apiFetch(
      `${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootMessageId)}/read`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      },
    ).then(response => { if (response.ok) invalidateActivity(); }).catch(() => undefined);
  }, [invalidateActivity, updateRows]);

  useEffect(() => {
    const totalUnread = channels.reduce((sum, ch) => {
      if (ch.archived || ch.muted) return sum;
      return sum + (ch.unreadCount || 0) + (ch.threadUnreadCount || 0);
    }, 0);
    document.title = totalUnread > 0 ? `(${totalUnread}) BubAI` : 'BubAI';
    if (isTauriDesktop()) {
      void appSetBadge(totalUnread);
    }
  }, [channels]);

  useEffect(() => {
    if (!isTauriDesktop() || !sidebarReady) return;
    let disposed = false;
    const drainRoute = async (fallback?: string) => {
      const raw = await appTakePendingRoute().catch(() => null) || fallback;
      if (disposed || typeof raw !== 'string') return;
      if (raw === '/settings') {
        setShowSettings(true);
        return;
      }
      if (raw === '/settings/updates') {
        setShowSettings(true);
        window.dispatchEvent(new CustomEvent('bubai:check-updates'));
        return;
      }
      const parsed = parseRouteString(raw);
      if (!parsed) return;
      if (parsed.page === 'workshop' && !isWorkshopEnabled()) {
        if (channelRef.current) {
          visit('messages', channelRef.current, undefined, true);
        } else if (location.pathname !== WORKSPACE_ENTRY_PATH) {
          history.replaceState(history.state, '', WORKSPACE_ENTRY_PATH);
        }
        window.dispatchEvent(new PopStateEvent('popstate'));
        return;
      }
      visit(
        parsed.page,
        parsed.channelId ?? undefined,
        parsed.messageId ?? undefined,
        false,
        parsed.agentId,
        parsed.page === 'workshop'
          ? {
              installationId: parsed.workshopInstallationId ?? null,
              pluginId: parsed.workshopPluginId ?? null,
            }
          : null,
      );
      window.dispatchEvent(new PopStateEvent('popstate'));
    };
    const offDeepLink = onDesktopEvent<string>('deeplink:navigate', route => { void drainRoute(route); });
    const offNotify = onDesktopEvent<string>('notification:clicked', route => { void drainRoute(route); });
    void Promise.all([offDeepLink.ready, offNotify.ready]).then(() => { if (!disposed) void drainRoute(); });
    const onFocus = () => { void drainRoute(); };
    window.addEventListener('focus', onFocus);
    return () => {
      disposed = true;
      offDeepLink();
      offNotify();
      window.removeEventListener('focus', onFocus);
    };
  }, [sidebarReady]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const initialRoute = parseWorkspaceRoute(window.location);
    bootstrapFailedRef.current = false;
    setWorkspaceError('');
    const linkedMessage = initialRoute.messageId;
    const preferred = initialRoute.channelId || (currentUserId && lastChannelId(currentUserId, workspaceId));
    const initialNavigation = jumpSequence.current;
    let completeList: Channel[] | undefined;
    let verifiedId = '';
    let targetMessage: Message | undefined;
    setResolvingLink(Boolean(linkedMessage));
    let scopeDenied = false;
    const matchesScope = (identity: { userId: string; organizationId?: string | null }) =>
      identity.userId === (currentUserId || 'u-owner') && (identity.organizationId || null) === auth.activeOrganizationId;
    const focusLink = () => {
      if (signal.aborted || scopeDenied || !targetMessage || initialNavigation !== jumpSequence.current) return;
      if (verifiedId === targetMessage.channelId || completeList?.some(ch => ch.id === targetMessage!.channelId)) {
        setResolvingLink(false);
        openMessage(targetMessage);
      }
    };
    const denyScope = () => {
      scopeDenied = true;
      setWorkspaceError('Access to this workspace could not be confirmed.');
      setResolvingLink(false);
      void historyCache.prune([]);
      setActiveChannelId('');
      setChannels([]);
      setSidebarReady(false);
      if (currentUserId) rememberChannel(currentUserId, workspaceId, '');
    };
    const checkTarget = async (id: string) => {
      if (!id || signal.aborted || scopeDenied) return;
      void historyCache.preload(id);
      const query = new URLSearchParams({ channelId: id, userId: currentUserId });
      const response = await apiFetch(`${SERVER_HTTP}/api/startup?${query}`, { signal });
      if (signal.aborted || scopeDenied) return;
      if (response.status === 403) { denyScope(); return; }
      if (!response.ok) return;
      const data = await response.json() as {
        userId: string; organizationId: string | null; channel: Omit<Channel, 'unreadCount'> | null;
      } | null;
      if (signal.aborted || scopeDenied || !data) return;
      if (!matchesScope(data)) { denyScope(); return; }
      // A full, authoritative list may have arrived while this narrower check was in flight.
      if (completeList) return;
      if (data.channel?.id !== id) {
        setResolvingLink(false);
        revokeChannel(id);
        return;
      }
      if (initialNavigation !== jumpSequence.current) return;
      verifiedId = id;
      const channel = { ...data.channel, unreadCount: 0 };
      setChannels(list => list.some(ch => ch.id === id) ? list : [...list, channel]);
      setActiveChannelId(id);
      focusLink();
    };

    if (preferred && (Boolean(initialRoute.channelId) || !linkedMessage)) void checkTarget(preferred).catch(() => {});
    if (linkedMessage) {
      void apiFetch(`${SERVER_HTTP}/api/messages/${encodeURIComponent(linkedMessage)}?userId=${encodeURIComponent(currentUserId)}`, { signal })
        .then(response => response.ok ? response.json() : null)
        .then(data => {
          if (signal.aborted || scopeDenied) return;
          if (!data?.message) { setResolvingLink(false); return; }
          targetMessage = data.message as Message;
          if (targetMessage.channelId !== initialRoute.channelId && !completeList) {
            void checkTarget(targetMessage.channelId).catch(() => {});
          }
          focusLink();
        }).catch(() => { if (!signal.aborted) setResolvingLink(false); });
    }

    void apiFetch(`${SERVER_HTTP}/api/bootstrap?userId=${encodeURIComponent(currentUserId)}`, { signal })
      .then(async response => {
        if (signal.aborted || scopeDenied) return;
        if (response.status === 403) { denyScope(); return; }
        if (!response.ok) throw new Error('Could not load workspace');
        const data = await response.json() as {
          auth?: { userId: string; organizationId?: string | null; locale?: string | null };
          user?: { id?: string; locale?: string | null };
          channels: Channel[]; participants: Participant[]; sessions: BotmuxSession[];
          asks: BotmuxPendingAsk[]; sidebarGroups?: SidebarGroup[];
          plugins?: { turnUsage?: WorkspaceTurnUsageState };
        };
        if (signal.aborted || scopeDenied || !Array.isArray(data.channels)) return;
        if (data.auth && !matchesScope(data.auth)) { denyScope(); return; }
        void hydrateUserLocale(data.user?.locale ?? data.auth?.locale);
        completeList = data.channels;
        if (targetMessage && !data.channels.some(ch => ch.id === targetMessage!.channelId)) setResolvingLink(false);
        void historyCache.prune(data.channels.map(ch => ch.id));
        setChannels(data.channels);
        bootstrapFailedRef.current = false;
        setSidebarReady(true);
        setSidebarGroups(data.sidebarGroups || []);
        setParticipants(data.participants || []);
        setSessions(data.sessions || []);
        setAsks(data.asks || []);
        setTurnUsageState(data.plugins?.turnUsage ?? null);
        const initialWorking: Record<string, ActiveWorkingTurn> = {};
        for (const turn of (data as { activeWorkingTurns?: ActiveWorkingTurn[] }).activeWorkingTurns || []) {
          initialWorking[turn.turnId] = turn;
        }
        setActiveWorkingTurns(initialWorking);
        const fallback = data.channels.find(ch => ch.id === preferred) ||
          data.channels.find(ch => !ch.archived) || data.channels[0];
        setActiveChannelId(active => data.channels.some(ch => ch.id === active) ? active : fallback?.id || '');
        focusLink();
      }).catch(() => {
        if (!signal.aborted) {
          bootstrapFailedRef.current = true;
          setWorkspaceError('Could not load the channel list.');
        }
      });
    return () => controller.abort();
  }, [currentUserId, workspaceId, auth.activeOrganizationId, auth.orgRevision, historyCache, revokeChannel, startupAttempt]);

  useEffect(() => {
    if (!activeChannelId) return;
    setActiveThreadRootId(null);
    setEditingMessageId(null);
    setShowPinsPanel(false);
    setShowSchedulesPanel(false);
    setShowMembersPanel(false);

    const enteringChannel = channelsRef.current.find((c) => c.id === activeChannelId);
    if (enteringChannel && enteringChannel.unreadCount > 0) {
      setUnreadDivider({ channelId: activeChannelId, since: enteringChannel.lastReadAt,
        firstUnreadMessageId: enteringChannel.firstUnreadMessageId });
    } else {
      setUnreadDivider(null);
    }

    if (wsRef.current?.readyState !== WebSocket.OPEN) channelHistory.invalidate();
    void channelHistory.refresh(readPageFor(activeChannelId));
  }, [activeChannelId, channelHistory, readPageFor]);

  useEffect(() => {
    if (!activeChannelId) return;
    const controller = new AbortController();
    setPins([]);
    setPinsLoading(true);
    setPinsError(null);
    apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(activeChannelId)}/pins`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not load pinned messages');
        const data = (await response.json()) as { pins: Message[] };
        if (!controller.signal.aborted) setPins(data.pins);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPinsError('Could not load pinned messages');
      })
      .finally(() => {
        if (!controller.signal.aborted) setPinsLoading(false);
      });
    return () => controller.abort();
  }, [activeChannelId, pinsRevision]);

  useEffect(() => {
    if (!activeChannelId) {
      setChannelMembersList([]);
      setChannelOwnerId(undefined);
      setMembersLoadedChannelId('');
      setMembersLoading(false);
      setMembersError(null);
      return;
    }
    const controller = new AbortController();
    const isSameLoadedChannel = membersLoadedChannelIdRef.current === activeChannelId;
    if (!isSameLoadedChannel) {
      setChannelMembersList([]);
      setChannelOwnerId(undefined);
      setMembersLoadedChannelId('');
      setMembersLoading(true);
    }
    setMembersError(null);
    apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(activeChannelId)}/members`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not load channel members');
        const data = (await response.json()) as { members: ChannelMember[]; ownerId?: string };
        if (controller.signal.aborted) return;
        setChannelMembersList(data.members);
        setChannelOwnerId(data.ownerId ?? undefined);
        setMembersLoadedChannelId(activeChannelId);
        setMembersError(null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMembersError('Could not load channel members');
      })
      .finally(() => {
        if (!controller.signal.aborted) setMembersLoading(false);
      });
    return () => controller.abort();
  }, [activeChannelId, membersRevision]);

  useEffect(() => {
    if (!jumpTarget || !timeline.hasPage ||
        jumpTarget.message.channelId !== activeChannelId) return;
    const controller = new AbortController();
    const { message, sequence, openThread } = jumpTarget;
    const rootId = message.threadId || message.id;

    async function navigate() {
      let page = channelHistory.snapshot();
      if (page.restored && !page.messages.some(row => row.id === rootId)) {
        await channelHistory.refresh(readPageFor(activeChannelId));
        if (controller.signal.aborted) return;
        page = channelHistory.snapshot();
      }
      while (!page.messages.some(row => row.id === rootId) && page.hasMore) {
        const previous = page;
        await channelHistory.older(readPageFor(activeChannelId));
        if (controller.signal.aborted) return;
        page = channelHistory.snapshot();
        if (page.nextCursor === previous.nextCursor && page.nextCursorId === previous.nextCursorId) break;
      }
      if (controller.signal.aborted) return;
      if (!page.messages.some(row => row.id === rootId)) throw new Error('This message is no longer available');
      const replyId = message.threadId ? message.id : openThread ? message.firstUnreadReplyId : undefined;
      setMessageFocus({
        channelId: activeChannelId,
        timeline: { id: rootId, sequence },
        reply: replyId ? { id: replyId, sequence } : undefined,
      });
      setActiveThreadRootId(message.threadId || (openThread ? rootId : null));
    }

    void navigate()
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setNavigationError(error instanceof Error ? error.message : 'Could not open the message');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setJumpTarget(null);
      });
    return () => controller.abort();
  }, [activeChannelId, channelHistory, jumpTarget, timeline.hasPage, readPageFor]);

  useEffect(() => {
    quoteAbortRef.current?.abort();
    quoteAbortRef.current = new AbortController();
    attemptedQuoteIdsRef.current = new Set();
    setResolvingReplyIds(new Set());
    if (!activeChannelId || !activeThreadRootId) {
      setThreadRoot(null);
      setThreadReplies([]);
      setThreadQuotedMessages([]);
      setThreadLoading(false);
      setThreadError(null);
      return () => {
        quoteAbortRef.current?.abort();
      };
    }
    const channelId = activeChannelId;
    const rootId = activeThreadRootId;
    const belongsToThread = (message: Message) =>
      message.channelId === channelId && message.threadId === rootId;
    const threadCacheKey = `${channelId}:${rootId}`;
    const cachedThread = threadCacheRef.current.get(threadCacheKey);
    const cachedRoot =
      channelHistory.snapshot().messages.find(
        (m) => m.channelId === activeChannelId && m.id === activeThreadRootId,
      ) ??
      cachedThread?.root ??
      null;
    const seedReplies: Message[] = cachedThread?.replies.length
      ? cachedThread.replies
      : (cachedRoot?.replyPreviews ?? []).filter(belongsToThread);
    setThreadRoot((current) =>
      current?.channelId === activeChannelId && current.id === activeThreadRootId
        ? current
        : cachedRoot,
    );
    setThreadReplies((current) => {
      const existing = current.filter(belongsToThread);
      if (existing.length > 0) return existing;
      return seedReplies;
    });
    setThreadQuotedMessages(cachedThread?.quotedMessages ?? []);
    setThreadLoading(!cachedThread?.replies.length);
    setThreadError(null);
    const controller = new AbortController();
    const url = `${SERVER_HTTP}/api/channels/${encodeURIComponent(activeChannelId)}/threads/${encodeURIComponent(activeThreadRootId)}`;

    async function loadThread() {
      const delays = [0, 600, 1500];
      let lastError: unknown;
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (controller.signal.aborted) return;
        if (delays[attempt] > 0) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, delays[attempt]);
            controller.signal.addEventListener('abort', () => {
              window.clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          if (controller.signal.aborted) return;
        }
        try {
          const response = await apiFetch(url, { signal: controller.signal });
          if (!response.ok) {
            const err = Object.assign(
              new Error(
                t('chat:thread.loadFailedHttp', 'Failed to load replies (HTTP {status})', {
                  status: response.status,
                }),
              ),
              { status: response.status },
            );
            if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
              throw err;
            }
            lastError = err;
            continue;
          }
          const data = (await response.json()) as {
            root?: Message;
            replies?: Message[];
            quotedMessages?: Message[];
          };
          if (controller.signal.aborted) return;
          const nextRoot = data.root || cachedRoot;
          const serverReplies = data.replies || [];
          const serverQuoted = (data.quotedMessages || []).filter(
            (q) => q.channelId === channelId,
          );
          const serverQuotedById = new Map(serverQuoted.map((q) => [q.id, q]));
          const serverThreadIds = new Set<string>([
            ...(nextRoot ? [nextRoot.id] : []),
            ...serverReplies.map((r) => r.id),
          ]);
          // If the server returned `quotedMessages` (modern API), any replyToId from the
          // fetched rows that isn't present was already confirmed deleted/unavailable.
          if (Array.isArray(data.quotedMessages)) {
            for (const row of [...(nextRoot ? [nextRoot] : []), ...serverReplies]) {
              if (
                row.replyToId &&
                !serverThreadIds.has(row.replyToId) &&
                !serverQuotedById.has(row.replyToId)
              ) {
                attemptedQuoteIdsRef.current.add(row.replyToId);
              }
            }
          }
          setThreadRoot(nextRoot);
          setThreadQuotedMessages((current) => {
            const merged = new Map<string, Message>();
            for (const q of current) {
              if (q.channelId === channelId) merged.set(q.id, q);
            }
            for (const q of serverQuoted) merged.set(q.id, q);
            return Array.from(merged.values());
          });
          setThreadReplies((current) => {
            const replies = new Map(serverReplies.map((reply) => [reply.id, reply]));
            const maxServerCreatedAt = serverReplies.reduce(
              (max, reply) => (reply.createdAt > max ? reply.createdAt : max),
              0,
            );
            for (const reply of current) {
              if (
                belongsToThread(reply) &&
                !replies.has(reply.id) &&
                reply.createdAt > maxServerCreatedAt
              ) {
                replies.set(reply.id, reply);
              }
            }
            const sorted = Array.from(replies.values()).sort(
              (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
            );
            const cache = threadCacheRef.current;
            if (cache.size >= 40 && !cache.has(threadCacheKey)) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
            cache.set(threadCacheKey, { root: nextRoot, replies: sorted, quotedMessages: serverQuoted });
            return sorted;
          });
          setThreadError(null);
          markThreadRead(channelId, rootId, currentUserId);
          return;
        } catch (err) {
          if (controller.signal.aborted) return;
          lastError = err;
          const status = (err as { status?: number })?.status;
          if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) break;
        }
      }
      if (!controller.signal.aborted) {
        console.error('[Web] Could not load thread replies:', lastError);
        setThreadError(t('chat:thread.loadFailed', 'Failed to load replies, please retry'));
        markThreadRead(channelId, rootId, currentUserId);
      }
    }

    void loadThread().finally(() => {
      if (!controller.signal.aborted) setThreadLoading(false);
    });
    return () => {
      controller.abort();
      quoteAbortRef.current?.abort();
    };
  }, [activeChannelId, activeThreadRootId, threadRetryNonce]);

  useEffect(() => {
    if (!activeChannelId || !activeThreadRootId || threadLoading) return;
    const knownIds = new Set<string>();
    if (threadRoot) knownIds.add(threadRoot.id);
    for (const r of displayThreadReplies) knownIds.add(r.id);
    for (const m of messages) {
      knownIds.add(m.id);
      for (const p of m.replyPreviews ?? []) knownIds.add(p.id);
    }
    for (const q of threadQuotedMessages) knownIds.add(q.id);

    const missingIds: string[] = [];
    for (const row of [...(threadRoot ? [threadRoot] : []), ...displayThreadReplies]) {
      const targetId = row.replyToId;
      if (
        !targetId ||
        targetId === threadRoot?.id ||
        row.content.startsWith('[View thread reply](#channel=') ||
        knownIds.has(targetId) ||
        attemptedQuoteIdsRef.current.has(targetId)
      ) {
        continue;
      }
      attemptedQuoteIdsRef.current.add(targetId);
      missingIds.push(targetId);
    }
    if (missingIds.length === 0) return;

    const signal = quoteAbortRef.current?.signal;
    const channelId = activeChannelId;
    const rootId = activeThreadRootId;
    setResolvingReplyIds((prev) => {
      const next = new Set(prev);
      for (const id of missingIds) next.add(id);
      return next;
    });

    for (const id of missingIds) {
      void apiFetch(
        `${SERVER_HTTP}/api/messages/${encodeURIComponent(id)}?userId=${encodeURIComponent(currentUserId)}`,
        { signal },
      )
        .then((res) => (res.ok ? (res.json() as Promise<{ message?: Message }>) : null))
        .then((data) => {
          if (signal?.aborted) return;
          const fetched = data?.message;
          if (!fetched || fetched.channelId !== channelId) return;
          setThreadQuotedMessages((prev) => {
            if (prev.some((q) => q.id === fetched.id)) return prev;
            const next = [...prev, fetched];
            const cacheKey = `${channelId}:${rootId}`;
            const cached = threadCacheRef.current.get(cacheKey);
            if (cached) {
              threadCacheRef.current.set(cacheKey, { ...cached, quotedMessages: next });
            }
            return next;
          });
        })
        .catch(() => {
          // Best-effort lookup; 404/network error leaves target marked unavailable.
        })
        .finally(() => {
          if (signal?.aborted) return;
          setResolvingReplyIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        });
    }
  }, [
    activeChannelId,
    activeThreadRootId,
    currentUserId,
    displayThreadReplies,
    messages,
    threadLoading,
    threadQuotedMessages,
    threadRoot,
  ]);

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const previewRequests = new Map<string, AbortController>();
    const unreadRequests = new Map<string, AbortController>();
    const unreadTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const refreshUnread = (channelId = '', delay = 80) => {
      if (closed || unreadTimers.has(channelId)) return;
      unreadTimers.set(channelId, setTimeout(async () => {
        unreadTimers.delete(channelId);
        unreadRequests.get(channelId)?.abort();
        const request = new AbortController();
        unreadRequests.set(channelId, request);
        const before = new Map(channelsRef.current.map(ch => [ch.id, ch]));
        const query = new URLSearchParams({ userId: currentUserIdRef.current });
        if (channelId) query.set('channelId', channelId);
        try {
          const response = await apiFetch(`${SERVER_HTTP}/api/unread?${query}`, { signal: request.signal });
          if (!response.ok) throw new Error('Could not refresh unread counts');
          const result = await response.json() as { channels?: ChannelUnreadSummary[] };
          if (request.signal.aborted || !result?.channels) return;
          const latest = new Map(channelsRef.current.map(ch => [ch.id, ch]));
          const summaries = new Map<string, ChannelUnreadSummary>();
          for (const summary of result.channels) {
            if (!latest.has(summary.id)) continue;
            if (sameUnreadState(before.get(summary.id), latest.get(summary.id))) summaries.set(summary.id, summary);
            else refreshUnread(summary.id);
          }
          setChannels(list => list.map(ch => {
            const summary = summaries.get(ch.id);
            return summary && sameUnreadState(ch, before.get(ch.id)) ? { ...ch, ...summary,
              firstUnreadMessageId: summary.firstUnreadMessageId, lastReadAt: summary.lastReadAt } : ch;
          }));
        } catch {
          if (!request.signal.aborted && !closed && wsRef.current?.readyState === WebSocket.OPEN)
            refreshUnread(channelId, Math.min(30_000, Math.max(delay * 2, 1000)));
        } finally {
          if (unreadRequests.get(channelId) === request) unreadRequests.delete(channelId);
        }
      }, delay));
    };
    refreshUnreadRef.current = refreshUnread;
    function recordUnreadRoot(msg: Message) {
      const roots = liveUnreadRoots.current;
      const previous = roots.get(msg.id);
      const activityAt = msg.card?.status === 'completed' ? msg.updatedAt ?? msg.createdAt : msg.createdAt;
      roots.set(msg.id, { channelId: msg.channelId, activityAt: Math.max(previous?.activityAt ?? 0, activityAt) });
      if (roots.size > 2048) roots.delete(roots.keys().next().value!);
      return !previous;
    }
    function recordUnreadThreadReply(msg: Message) {
      if (!msg.threadId) return false;
      const replies = liveUnreadThreadReplies.current;
      const existed = replies.has(msg.id);
      replies.set(msg.id, { channelId: msg.channelId, threadId: msg.threadId });
      if (replies.size > 2048) replies.delete(replies.keys().next().value!);
      return !existed;
    }

    const refreshThreadPreview = async (channelId: string, rootId: string) => {
      previewRequests.get(rootId)?.abort();
      const controller = new AbortController();
      previewRequests.set(rootId, controller);
      try {
        const response = await apiFetch(
          `${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/preview`,
          { signal: controller.signal },
        );
        if (!response.ok) return;
        const preview = (await response.json()) as Pick<Message, 'replyCount' | 'replyPreviews'>;
        if (controller.signal.aborted) return;
        updateRows(channelId, (current) =>
          current.map((root) => root.id === rootId ? { ...root, ...preview } : root),
        );
      } catch (error) {
        if (!controller.signal.aborted) console.error('[Web] Could not refresh thread preview:', error);
      } finally {
        if (previewRequests.get(rootId) === controller) previewRequests.delete(rootId);
      }
    };

    const HEARTBEAT_MS = 25_000;
    const PONG_TIMEOUT_MS = 50_000;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    let hasConnectedOnce = false;
    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const connect = () => {
      if (closed) return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const existing = wsRef.current;
      if (
        existing &&
        (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      stopHeartbeat();
      setWsConnected(false);
      let opened = false;
      let lastInboundAt = Date.now();
      const ws = new WebSocket(buildAuthenticatedWsUrl(SERVER_HTTP));
      wsRef.current = ws;

      const handleDisconnect = (code?: number) => {
        if (closed || wsRef.current !== ws) return;
        const isServiceRestart = code === 1012;
        const reconnectDelay = isServiceRestart
          ? 200 + Math.floor(Math.random() * 300)
          : Math.min(1000 * 2 ** Math.min(reconnectAttempt, 4), 15_000);
        reconnectAttempt = isServiceRestart ? 0 : reconnectAttempt + 1;
        wsRef.current = null;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        try {
          ws.close();
        } catch {
          // Ignore close errors on half-open sockets
        }
        for (const entry of historyCache.values()) entry.invalidate();
        setWsConnected(false);
        setReconnecting(true);
        stopHeartbeat();
        if (opened) {
          for (const send of pendingSends.current.values()) void send.checkDelivery();
        }
        if (timer) clearTimeout(timer);
        if (auth.authRequired && !opened) {
          // Browser WebSocket hides HTTP 401 on handshake failure; probe session via raw fetch
          // (without mutating Better Auth's useSession store) so Workspace stays mounted under SessionExpiredOverlay.
          void desktopAuthFetch(`${SERVER_HTTP}/api/auth/get-session`, { credentials: 'include' })
            .then(async (res) => {
              if (closed) return;
              const data = res.ok
                ? ((await res.json().catch(() => null)) as { user?: unknown } | null)
                : null;
              if (
                classifyWsSessionProbeResult({
                  status: res.status,
                  hasUser: Boolean(data?.user),
                }) === 'unauthorized'
              ) {
                notifyUnauthorized();
                return;
              }
              timer = setTimeout(connect, reconnectDelay);
            })
            .catch(() => {
              if (!closed) {
                timer = setTimeout(connect, reconnectDelay);
              }
            });
          return;
        }
        timer = setTimeout(connect, reconnectDelay);
      };

      connectTimer = setTimeout(() => handleDisconnect(), PONG_TIMEOUT_MS);

      ws.onopen = () => {
        opened = true;
        lastInboundAt = Date.now();
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (closed || wsRef.current !== ws) {
          ws.close();
          return;
        }
        reconnectAttempt = 0;
        setWsConnected(true);
        setReconnecting(false);
        if (bootstrapFailedRef.current) {
          bootstrapFailedRef.current = false;
          setStartupAttempt((n) => n + 1);
        }
        const isReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        ws.send(
          JSON.stringify({ type: 'presence.identify', payload: { userId: currentUserIdRef.current } }),
        );
        for (const send of pendingSends.current.values()) void send.checkDelivery();
        const visibleChannel = channelRef.current;
        if (isReconnect) {
          // A snapshot fetched before reconnection may have missed changes.
          // Keep it visible while reconciling its full range; avoid cancelling
          // in-flight initial `/messages` requests during the very first connect.
          for (const entry of historyCache.values()) {
            entry.invalidate();
            entry.cancel();
          }
          if (visibleChannel) void historyCache.peek(visibleChannel)?.refresh(readPageFor(visibleChannel));
          invalidateActivity();
          refreshUnread();
          if (visibleChannel) setMembersRevision((revision) => revision + 1);
        }
        stopHeartbeat();
        heartbeatTimer = setInterval(() => {
          if (closed || wsRef.current !== ws) return;
          if (Date.now() - lastInboundAt >= PONG_TIMEOUT_MS) {
            handleDisconnect();
            return;
          }
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'ping' }));
            } catch {
              handleDisconnect();
            }
          }
        }, HEARTBEAT_MS);
      };

      ws.onmessage = (evt) => {
        if (wsRef.current !== ws) return;
        lastInboundAt = Date.now();
        const activeChannelId = channelRef.current;
        try {
          const event = JSON.parse(evt.data) as { type: string; payload: unknown };
          if (event.type === 'pong') return;
          if (['message.created', 'message.updated', 'message.deleted'].includes(event.type) || event.type.startsWith('channel.')) {
            invalidateActivity();
          }
          if (event.type === 'message.created') {
            const msg = event.payload as Message;
            setActiveWorkingTurns((prev) => {
              if (!prev[msg.id]) return prev;
              const next = { ...prev };
              delete next[msg.id];
              return next;
            });
            if (msg.card?.status === 'running') {
              setRunningMessageChannelMap((prev) => ({ ...prev, [msg.id]: msg.channelId }));
            }
            setTypingByChannel((prev) => {
              const chMap = prev[msg.channelId];
              if (!chMap || !chMap[msg.senderId]) return prev;
              const nextCh = { ...chMap };
              delete nextCh[msg.senderId];
              return { ...prev, [msg.channelId]: nextCh };
            });
            if (isTauriDesktop()) {
              const alert = messageAlert(msg, channelsRef.current.find(c => c.id === msg.channelId), {
                userId: currentUserIdRef.current,
                enabled: desktopNotificationsRef.current,
                focused: !document.hidden && document.hasFocus(),
                mentioned: contentMentionsCurrentUser(msg.content),
              }, participantsRef.current.find(p => p.id === msg.senderId)?.name, translate);
              if (alert && desktopAlertHistory.current.take(`message:${msg.id}`))
                void appNotify(alert).catch(error => console.warn('[Desktop] Could not show message alert', error));
            } else if (
              desktopNotificationsRef.current &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted' &&
              msg.senderId !== currentUserIdRef.current &&
              (document.hidden || msg.channelId !== activeChannelId)
            ) {
              const targetCh = channelsRef.current.find((c) => c.id === msg.channelId);
              if (targetCh && !targetCh.muted) {
                const sender = participantsRef.current.find((p) => p.id === msg.senderId);
                const chLabel = getChannelDisplayTitle(targetCh, translate);
                const title = `${sender?.name || msg.senderId} · ${chLabel}`;
                const body = msg.content.trim().slice(0, 120) || 'Sent an attachment';
                const notif = new Notification(title, { body });
                notif.onclick = () => {
                  window.focus();
                  openMessage(msg);
                };
              }
            }
            const isOwnHumanMessage =
              msg.senderRole === 'human' && msg.senderId === currentUserIdRef.current;
            const mentionsMe = !isOwnHumanMessage && contentMentionsCurrentUser(msg.content);
            const isViewingThisThread = Boolean(msg.threadId) &&
              msg.channelId === activeChannelId && msg.threadId === activeThreadRootRef.current;
            const unreadReply = !isOwnHumanMessage && !isViewingThisThread && (!msg.threadId || recordUnreadThreadReply(msg));
            addCreatedMessage(msg, unreadReply, isViewingThisThread);
            confirmMessageDelivery(msg);
            if (msg.threadId) {
              if (unreadReply) {
                setChannels((prev) =>
                  prev.map((c) =>
                    c.id === msg.channelId
                      ? {
                          ...c,
                          threadUnreadCount: (c.threadUnreadCount || 0) + 1,
                          ...(mentionsMe ? { mentionCount: (c.mentionCount || 0) + 1 } : {}),
                        }
                      : c,
                  ),
                );
              }
              if (previewRequests.has(msg.threadId)) void refreshThreadPreview(msg.channelId, msg.threadId);
              if (isViewingThisThread && !isOwnHumanMessage) {
                markThreadRead(msg.channelId, msg.threadId, currentUserIdRef.current);
              }
            } else {
              if (!isOwnHumanMessage && recordUnreadRoot(msg)) {
                setChannels((prev) =>
                  prev.map((c) =>
                    c.id === msg.channelId
                      ? {
                          ...c,
                          unreadCount: (c.unreadCount || 0) + 1,
                          firstUnreadMessageId: c.unreadCount ? c.firstUnreadMessageId : msg.id,
                          ...(mentionsMe ? { mentionCount: (c.mentionCount || 0) + 1 } : {}),
                        }
                      : c,
                  ),
                );
              }
            }
          } else if (event.type === 'message.send_failed') {
            const { messageId, message } = event.payload as { messageId: string; message: string };
            pendingSends.current.get(messageId)?.finish('failed', message);
          } else if (event.type === 'message.updated') {
            const msg = event.payload as Message;
            const activeChannelId = channelRef.current;
            setRunningMessageChannelMap((prev) => {
              if (msg.card?.status === 'running') {
                return prev[msg.id] === msg.channelId ? prev : { ...prev, [msg.id]: msg.channelId };
              }
              if (!(msg.id in prev)) return prev;
              const next = { ...prev };
              delete next[msg.id];
              return next;
            });
            if (msg.justCompleted) {
              if (msg.threadId) {
                const isViewingThisThread =
                  msg.channelId === activeChannelId && msg.threadId === activeThreadRootRef.current;
                if (!isViewingThisThread) {
                  if (recordUnreadThreadReply(msg)) {
                    setChannels((prev) =>
                      prev.map((c) =>
                        c.id === msg.channelId
                          ? { ...c, threadUnreadCount: (c.threadUnreadCount || 0) + 1 }
                          : c,
                      ),
                    );
                    updateRows(msg.channelId, (prev) =>
                      prev.map((root) =>
                        root.id === msg.threadId
                          ? { ...root, firstUnreadReplyId: root.firstUnreadReplyId || msg.id, unreadReplyCount: (root.unreadReplyCount ?? 0) + 1 }
                          : root,
                      ),
                    );
                  }
                } else {
                  markThreadRead(msg.channelId, msg.threadId, currentUserIdRef.current);
                }
              } else if (msg.senderId !== currentUserIdRef.current && recordUnreadRoot(msg)) {
                setChannels((prev) =>
                  prev.map((c) =>
                    c.id === msg.channelId
                      ? { ...c, unreadCount: (c.unreadCount || 0) + 1, firstUnreadMessageId: c.unreadCount ? c.firstUnreadMessageId : msg.id }
                      : c,
                  ),
                );
              }
            }
            // Completions can revive an already-read old card. Its authoritative
            // status can be unknown after eviction, another tab, or a reconnect.
            if (msg.justCompleted || msg.senderRole === 'human') refreshUnread(msg.channelId);
            const updateMessage = (row: Message) => applyMessageEdit(row, msg);
            updateRows(msg.channelId, (prev) => {
              if (msg.threadId) {
                return prev.map((root) =>
                  root.id === msg.threadId && root.replyPreviews
                    ? {
                        ...root,
                        replyPreviews: applyMessageEditInOrder(root.replyPreviews, msg).slice(
                          -THREAD_REPLY_PREVIEW_LIMIT,
                        ),
                      }
                    : root,
                );
              }
              return applyMessageEditInOrder(prev, msg);
            });
            if (msg.threadId && previewRequests.has(msg.threadId)) {
              void refreshThreadPreview(msg.channelId, msg.threadId);
            }
            setThreadReplies((prev) => applyMessageEditInOrder(prev, msg));
            setThreadRoot((prev) => prev && updateMessage(prev));
            setThreadQuotedMessages((prev) =>
              prev.some((q) => q.id === msg.id) ? prev.map(updateMessage) : prev,
            );
            for (const [key, cached] of threadCacheRef.current.entries()) {
              if (cached.quotedMessages.some((q) => q.id === msg.id)) {
                threadCacheRef.current.set(key, {
                  ...cached,
                  quotedMessages: cached.quotedMessages.map(updateMessage),
                });
              }
            }
            setPins((prev) => prev.map(updateMessage));
          } else if (event.type === 'message.deleted') {
            const { id, channelId, threadId } = event.payload as {
              id: string;
              channelId: string;
              threadId?: string;
            };
            liveUnreadRoots.current.delete(id);
            liveUnreadThreadReplies.current.delete(id);
            refreshUnread(channelId);
            if (threadId) {
              updateRows(channelId, (prev) => prev.map((root) =>
                root.id === threadId
                  ? {
                    ...root,
                    replyCount: Math.max(0, (root.replyCount ?? 0) - 1),
                    replyPreviews: root.replyPreviews?.filter((reply) => reply.id !== id),
                  }
                  : root,
              ));
              if (historyCache.peek(channelId)?.snapshot().messages.some((root) => root.id === threadId)) {
                void refreshThreadPreview(channelId, threadId);
              }
            } else {
              previewRequests.get(id)?.abort();
              updateRows(channelId, (prev) => prev.filter((m) => m.id !== id));
            }
            setThreadReplies((prev) => prev.filter((r) => r.id !== id));
            setThreadQuotedMessages((prev) =>
              prev.some((q) => q.id === id) ? prev.filter((q) => q.id !== id) : prev,
            );
            for (const [key, cached] of threadCacheRef.current.entries()) {
              if (cached.quotedMessages.some((q) => q.id === id)) {
                threadCacheRef.current.set(key, {
                  ...cached,
                  quotedMessages: cached.quotedMessages.filter((q) => q.id !== id),
                });
              }
            }
            setPins((prev) => prev.filter((pin) => pin.id !== id));
            if (activeThreadRootRef.current === id) setActiveThreadRootId(null);
          } else if (event.type === 'schedule.updated') {
            const updated = (event.payload as { schedule?: AgentSchedule } | undefined)?.schedule;
            if (updated?.id && updated.lastRunStatus !== 'running') {
              setScheduleProgressById((prev) => {
                if (!prev[updated.id]) return prev;
                const next = { ...prev };
                delete next[updated.id];
                return next;
              });
            }
            setScheduleRevision((n) => n + 1);
          } else if (event.type === 'schedule.deleted') {
            const deletedId = (event.payload as { scheduleId?: string } | undefined)?.scheduleId;
            if (deletedId) {
              setScheduleProgressById((prev) => {
                if (!prev[deletedId]) return prev;
                const next = { ...prev };
                delete next[deletedId];
                return next;
              });
            }
            setScheduleRevision((n) => n + 1);
          } else if (event.type === 'schedule.progress') {
            const payload = event.payload as {
              scheduleId?: string;
              progress?: AgentProgressSnapshot;
            } | undefined;
            if (payload?.scheduleId && payload.progress) {
              const sid = payload.scheduleId;
              const snap = payload.progress;
              setScheduleProgressById((prev) => ({ ...prev, [sid]: snap }));
            }
          } else if (event.type === 'workshop.turn_usage.updated') {
            const nextState = (event.payload as { turnUsage?: WorkspaceTurnUsageState } | undefined)?.turnUsage ?? null;
            setTurnUsageState(nextState);
            for (const entry of historyCache.values()) {
              entry.cancel();
              entry.invalidate();
            }
            const visibleChannel = channelRef.current;
            if (visibleChannel) {
              void historyCache.peek(visibleChannel)?.refresh(readPageFor(visibleChannel));
            }
          } else if (event.type === 'reaction.updated') {
            const { messageId, reactions } = event.payload as {
              messageId: string;
              reactions: ReactionGroup[];
            };
            const updateReaction = (row: Message) => row.id === messageId ? { ...row, reactions } : row;
            for (const entry of historyCache.values()) {
              entry.mutate(rows => rows.map(row => row.replyPreviews?.some(reply => reply.id === messageId)
                ? { ...row, replyPreviews: row.replyPreviews.map(updateReaction) }
                : updateReaction(row)));
            }
            setThreadReplies((prev) =>
              prev.some((r) => r.id === messageId)
                ? prev.map((r) => (r.id === messageId ? { ...r, reactions } : r))
                : prev,
            );
            setThreadRoot((prev) =>
              prev && prev.id === messageId ? { ...prev, reactions } : prev,
            );
          } else if (event.type === 'pins.updated') {
            const { channelId, pins: nextPins } = event.payload as {
              channelId: string;
              pins: Message[];
            };
            if (channelId === activeChannelId) {
              applyPins(nextPins);
            } else {
              const pinned = new Set(nextPins.map(row => row.id));
              updateRows(channelId, rows => rows.map(row => ({ ...row, pinned: pinned.has(row.id) })));
            }
          } else if (event.type === 'channel.members.updated') {
            const { channelId, members, ownerId } = event.payload as {
              channelId: string;
              members: ChannelMember[];
              ownerId?: string;
            };
            const ids = new Set<string>();
            for (const m of members || []) {
              if (m.userId) ids.add(m.userId);
              if (m.agentId) ids.add(m.agentId);
            }
            if (ownerId) ids.add(ownerId);
            setChannels((prev) =>
              prev.map((c) => (c.id === channelId ? { ...c, memberIds: Array.from(ids) } : c)),
            );
            if (channelId === activeChannelId) {
              setChannelMembersList(members);
              setChannelOwnerId(ownerId ?? undefined);
              setMembersLoadedChannelId(channelId);
              setMembersLoading(false);
              setMembersError(null);
            }
          } else if (event.type === 'channel.created') {
            const ch = event.payload as Channel;
            setChannels((prev) => {
              if (!prev.some((c) => c.id === ch.id)) return [...prev, ch];
              return prev.map((c) =>
                c.id === ch.id
                  ? {
                      ...ch,
                      ...c,
                      autoTitleStatus: c.autoTitleStatus ?? ch.autoTitleStatus,
                    }
                  : c,
              );
            });
          } else if (event.type === 'channel.updated') {
            const ch = event.payload as Channel;
            const channelMeta = stripChannelUnreadFields(ch);
            const isAutoUnhideDm =
              !channelsRef.current.some((c) => c.id === ch.id) &&
              ch.kind === 'dm' &&
              Boolean(ch.dmKey?.split('|').includes(`u:${currentUserIdRef.current}`));
            setChannels((prev) => {
              if (prev.some((c) => c.id === ch.id)) {
                return prev.map((c) =>
                  c.id === ch.id
                    ? {
                        ...c,
                        ...channelMeta,
                      }
                    : c,
                );
              }
              // Auto-unhide DM when a new message arrives for currentUserId
              if (
                ch.kind === 'dm' &&
                ch.dmKey?.split('|').includes(`u:${currentUserIdRef.current}`)
              ) {
                return [
                  ...prev,
                  {
                    ...channelMeta,
                    unreadCount: 0,
                  },
                ];
              }
              return prev;
            });
            setChannelSettingsTarget((prev) =>
              prev && prev.id === ch.id ? { ...prev, ...channelMeta } : prev,
            );
            if (isAutoUnhideDm) refreshUnread(ch.id);
          } else if (event.type === 'channel.deleted') {
            const { id } = event.payload as { id: string };
            historyCache.remove(id);
            setChannels((prev) => {
              const remaining = prev.filter((c) => c.id !== id);
              if (channelRef.current === id) {
                const fallback = remaining.find((c) => !c.archived) || remaining[0];
                setActiveChannelId(fallback?.id || '');
              }
              return remaining;
            });
          } else if (event.type === 'agent.working') {
            const turn = event.payload as ActiveWorkingTurn;
            if (turn?.turnId) {
              setActiveWorkingTurns((prev) => ({ ...prev, [turn.turnId]: turn }));
            }
          } else if (event.type === 'agent.idle') {
            const { turnId } = event.payload as { turnId: string };
            if (turnId) {
              setActiveWorkingTurns((prev) => {
                if (!prev[turnId]) return prev;
                const next = { ...prev };
                delete next[turnId];
                return next;
              });
            }
          } else if (event.type === 'typing.updated') {
            const { channelId: tChannelId, userId: tUserId } = event.payload as {
              channelId: string;
              userId: string;
            };
            if (tUserId && tUserId !== currentUserIdRef.current) {
              setTypingByChannel((prev) => ({
                ...prev,
                [tChannelId]: {
                  ...(prev[tChannelId] || {}),
                  [tUserId]: Date.now() + 3500,
                },
              }));
            }
          } else if (event.type === 'presence.updated') {
            const { participants: next } = event.payload as {
              participants: Participant[];
            };
            setParticipants(next);
            setPresenceRevision((r) => r + 1);
          } else if (event.type === 'sessions.updated') {
            const payload = event.payload as { sessions?: BotmuxSession[] } | BotmuxSession[] | null;
            const next = Array.isArray(payload)
              ? payload
              : Array.isArray(payload?.sessions)
                ? payload.sessions
                : null;
            if (next) setSessions(next);
          } else if (event.type === 'asks.updated') {
            const payload = event.payload as { asks?: BotmuxPendingAsk[] } | BotmuxPendingAsk[] | null;
            const next = Array.isArray(payload)
              ? payload
              : Array.isArray(payload?.asks)
                ? payload.asks
                : null;
            if (next) setAsks(next);
          }
        } catch (err) {
          console.error('[Web] WS parse error:', err);
        }
      };

      ws.onclose = (evt) => {
        handleDisconnect(evt.code);
      };

      ws.onerror = () => {
        // onclose will follow and schedule reconnect
      };
    };

    const reconnectIfNeeded = () => {
      if (closed) return;
      const current = wsRef.current;
      if (!current || (current.readyState !== WebSocket.OPEN && current.readyState !== WebSocket.CONNECTING)) {
        reconnectAttempt = 0;
        connect();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') reconnectIfNeeded();
    };

    wsReconnectRef.current = reconnectIfNeeded;
    window.addEventListener('online', reconnectIfNeeded);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    connect();
    return () => {
      closed = true;
      wsReconnectRef.current = null;
      refreshUnreadRef.current = null;
      window.removeEventListener('online', reconnectIfNeeded);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopHeartbeat();
      if (timer) clearTimeout(timer);
      for (const entry of historyCache.values()) entry.cancel();
      for (const request of previewRequests.values()) request.abort();
      for (const request of unreadRequests.values()) request.abort();
      for (const handle of unreadTimers.values()) clearTimeout(handle);
      for (const send of pendingSends.current.values()) send.finish();
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
  }, [addCreatedMessage, applyPins, auth.orgRevision, confirmMessageDelivery, historyCache, invalidateActivity, readPageFor, updateRows]);

  useEffect(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({ type: 'presence.identify', payload: { userId: currentUserId } }),
      );
    }
  }, [currentUserId]);

  useEffect(() => {
    if (!terminalSessionId) {
      setTerminalLink(null);
      setSessionHistory(null);
      return;
    }
    const controller = new AbortController();
    apiFetch(`${SERVER_HTTP}/api/sessions/${encodeURIComponent(terminalSessionId)}/write-link`, {
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((d: { url?: string | null }) => {
        if (!controller.signal.aborted) {
          setTerminalLink({ sessionId: terminalSessionId, url: d.url || null });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setTerminalLink({ sessionId: terminalSessionId, url: null });
        }
      });
    return () => controller.abort();
  }, [terminalSessionId]);

  const byCreatedDesc = (a: { createdAt?: number }, b: { createdAt?: number }) =>
    (b.createdAt ?? 0) - (a.createdAt ?? 0);
  const byOnlineThenCreatedDesc = (a: Participant, b: Participant) =>
    (a.status === 'online' ? 0 : 1) - (b.status === 'online' ? 0 : 1) ||
    byCreatedDesc(a, b);
  const humans = participants.filter((p) => p.role === 'human');
  const agents = participants.filter((p) => p.role === 'agent');
  const activeAgents = agents.filter((a) => !a.archived).sort(byOnlineThenCreatedDesc);
  const archivedAgents = agents.filter((a) => a.archived).sort(byCreatedDesc);
  const notesToSelfLabel = t('chat:channel.notesToSelf', 'Notes to self');
  const conversationSections = [
    { key: 'starred', title: t('chat:messages.categories.starred', 'Starred') },
    ...sidebarGroups.map(g => ({ key: 'group:' + g.id, title: g.name })),
    { key: 'channels', title: t('chat:channel.channels', 'Channels') },
    { key: 'dms', title: t('chat:channel.directMessages', 'Direct Messages') },
  ];
  const sectionRows = new Map(conversationSections.map(section => [section.key, [] as Channel[]]));
  const sectionTotalCount = new Map(conversationSections.map(section => [section.key, 0]));
  const archivedChannels = channels.filter(ch => ch.kind !== 'dm' && ch.archived).sort(byCreatedDesc);
  for (const ch of channels) {
    if (ch.archived) continue;
    let key = ch.kind === 'dm' ? 'dms' : 'channels';
    if (ch.starred) key = 'starred';
    else if (ch.groupId && sectionRows.has('group:' + ch.groupId)) key = 'group:' + ch.groupId;
    sectionTotalCount.set(key, (sectionTotalCount.get(key) ?? 0) + 1);
    if (!sectionView.unreads.includes(key) || hasSidebarUnread(ch) || (page === 'messages' && ch.id === activeChannelId)) {
      sectionRows.get(key)?.push(ch);
    }
  }
  for (const rows of sectionRows.values()) rows.sort(byCreatedDesc);
  const selfDmKey = ['u:' + currentUserId, 'u:' + currentUserId].join('|');
  const selfDm = channels.find(ch => ch.kind === 'dm' && ch.dmKey === selfDmKey);
  const visibleConversationSections = conversationSections.filter(({ key }) => {
    if (key.startsWith('group:')) return true;
    const total = sectionTotalCount.get(key) ?? 0;
    if (key === 'channels') return total > 0 || archivedChannels.length > 0;
    if (key === 'dms') return total > 0 || (!selfDm && Boolean(currentUserId));
    return total > 0;
  });
  const sidebarOrder = visibleConversationSections.flatMap(({ key }) => sectionView.collapsed.includes(key) ? [] : sectionRows.get(key) ?? []);
  const displayChannel = useCallback((channel: Channel) => {
    if (channel.kind !== 'dm') return channel;
    if (channel.dmKey === selfDmKey) return { ...channel, topic: notesToSelfLabel };
    const label = groupDmLabel(channel.dmKey, currentUserId, participants);
    if (label) return { ...channel, topic: label };
    const peer = channel.dmKey?.split('|').find(key => key !== 'u:' + currentUserId);
    const person = peer && participants.find(p => peer === (p.role === 'agent' ? 'a:' : 'u:') + p.id);
    return person ? { ...channel, topic: person.name } : channel;
  }, [currentUserId, notesToSelfLabel, participants, selfDmKey]);
  const activeChannel = useMemo(() => {
    const channel = channels.find(c => c.id === activeChannelId);
    return channel && displayChannel(channel);
  }, [channels, activeChannelId, displayChannel]);
  const workingChannelIds = new Set([
    ...Object.values(runningMessageChannelMap),
    ...Object.values(activeWorkingTurns).map((turn) => turn.channelId),
  ]);
  const activeTypingMap = typingByChannel[activeChannelId] || {};
  const activeTypingLabels = Object.entries(activeTypingMap)
    .filter(([, expiresAt]) => expiresAt > Date.now())
    .map(([uid]) => participants.find((p) => p.id === uid)?.name || uid);

  useEffect(() => {
    const hasEntries = Object.values(typingByChannel).some((m) => Object.keys(m).length > 0);
    if (!hasEntries) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setTypingByChannel((prev) => {
        let changed = false;
        const next: Record<string, Record<string, number>> = {};
        for (const [chId, usersMap] of Object.entries(prev)) {
          const kept: Record<string, number> = {};
          for (const [uid, exp] of Object.entries(usersMap)) {
            if (exp > now) kept[uid] = exp;
            else changed = true;
          }
          if (Object.keys(kept).length > 0) next[chId] = kept;
          else if (Object.keys(usersMap).length > 0) changed = true;
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [typingByChannel]);

  useEffect(() => {
    if (rawPage !== 'workshop' || workshopEnabled) return;
    if (activeChannelId) {
      visit('messages', activeChannelId, undefined, true);
      return;
    }
    if (location.pathname !== WORKSPACE_ENTRY_PATH) {
      history.replaceState(history.state, '', WORKSPACE_ENTRY_PATH);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }, [rawPage, workshopEnabled, activeChannelId, visit]);

  useEffect(() => {
    if (!activeChannelId) return;
    if (currentUserId) rememberChannel(currentUserId, workspaceId, activeChannelId);
    const route = parseWorkspaceRoute(window.location);
    if (route.page !== 'messages' || route.messageId) return;
    if (route.channelId === activeChannelId) return;
    visit('messages', activeChannelId, undefined, true);
  }, [activeChannelId, currentUserId, workspaceId, visit]);

  const closeThread = useCallback(() => {
    jumpSequence.current++;
    setResolvingLink(false);
    setJumpTarget(null);
    setActiveThreadRootId(null);
    setMessageFocus((current) => (current?.reply ? { ...current, reply: undefined } : current));
  }, []);

  useEffect(() => {
    const onRouteChange = () => {
      const route = parseWorkspaceRoute(window.location);
      setMobileNavOpen(false);
      setSelectedAgentProfileId(route.agentId);
      setWorkshopRouteTarget({
        installationId: route.workshopInstallationId ?? null,
        pluginId: route.workshopPluginId ?? null,
        botId: null,
      });
      setTerminalSessionId(null);
      setShowPinsPanel(false);
      setShowSchedulesPanel(false);
      if (route.page === 'agents' || route.page === 'activity' || (route.page === 'workshop' && isWorkshopEnabled())) {
        if (route.channelId && channelsRef.current.some(channel => channel.id === route.channelId)) {
          openChannel(route.channelId, { syncUrl: false, preserveAgent: Boolean(route.agentId) });
        } else {
          closeThread();
        }
        return;
      }
      if (route.messageId) {
        const navigation = ++jumpSequence.current;
        void apiFetch(
          `${SERVER_HTTP}/api/messages/${encodeURIComponent(route.messageId)}?userId=${encodeURIComponent(currentUserIdRef.current)}`,
        )
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { message?: Message } | null) => {
            if (d?.message && navigation === jumpSequence.current) openMessage(d.message);
          })
          .catch(() => undefined);
      } else if (route.channelId && channelsRef.current.some((c) => c.id === route.channelId)) {
        openChannel(route.channelId, { syncUrl: false });
      }
    };
    window.addEventListener('popstate', onRouteChange);
    return () => {
      window.removeEventListener('popstate', onRouteChange);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        if (activeModal(document)) return;
        const ordered = sidebarOrder;
        const list = event.shiftKey
          ? ordered.filter(c => hasSidebarUnread(c) || c.id === activeChannelId)
          : ordered;
        if (list.length <= 1) return;
        event.preventDefault();
        const idx = list.findIndex((c) => c.id === activeChannelId);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
        openChannel(list[nextIdx]!.id);
        return;
      }
      if (event.key === 'Escape' && !event.isComposing && !event.altKey && !event.metaKey && !event.ctrlKey) {
        const modal = activeModal(document);
        if (modal && modal.id !== 'workspace-navigation') return;
        if (drawerOpen) {
          event.preventDefault();
          setMobileNavOpen(false);
          navButton.current?.focus();
        } else if (showPinsPanel) {
          event.preventDefault();
          closePins();
        } else if (showSchedulesPanel) {
          event.preventDefault();
          setShowSchedulesPanel(false);
        } else if (selectedAgentProfileId) {
          event.preventDefault();
          closeAgentProfile(true);
        } else if (terminalSessionId) {
          event.preventDefault();
          setTerminalSessionId(null);
          setTerminalReturnAgentId(null);
        } else if (page === 'messages' && activeThreadRootId) {
          if (document.querySelector('.buzz-popover-popup:not([data-closed]), [data-mention], [data-slash-menu]')) {
            return;
          }
          event.preventDefault();
          closeThread();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    sidebarOrder,
    activeChannelId,
    showPinsPanel,
    showSchedulesPanel,
    selectedAgentProfileId,
    terminalSessionId,
    activeThreadRootId,
    page,
    closeThread,
    drawerOpen,
  ]);

  const handleTyping = () => {
    if (!activeChannelId || activeChannel?.archived || wsRef.current?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - lastTypingSentRef.current < 1500) return;
    lastTypingSentRef.current = now;
    wsRef.current.send(
      JSON.stringify({
        type: 'typing.start',
        payload: { channelId: activeChannelId, userId: currentUserId },
      }),
    );
  };

  const changeDesktopNotifications = (enabled: boolean) => {
    setDesktopNotifications(enabled);
    try {
      localStorage.setItem(DESKTOP_NOTIFICATIONS_KEY, String(enabled));
    } catch {
      // ignore
    }
  };

  const requestDeleteMessage = (messageId: string) => {
    const target =
      messages.find((m) => m.id === messageId) ||
      threadReplies.find((m) => m.id === messageId) ||
      (threadRoot?.id === messageId ? threadRoot : null);
    if (target) {
      setDeleteMessageTarget(target);
    } else {
      void handleDeleteMessage(messageId);
    }
  };

  const handleConfirmDeleteMessage = async () => {
    if (!deleteMessageTarget || deleteMessagePending) return;
    setDeleteMessagePending(true);
    try {
      await handleDeleteMessage(deleteMessageTarget.id);
      setDeleteMessageTarget(null);
    } finally {
      setDeleteMessagePending(false);
    }
  };

  const handleToggleChannelMute = async (channel: Channel, muted: boolean): Promise<boolean> => {
    const res = await apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}/mute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: currentUserId, muted }),
    });
    if (!res.ok) {
      setNavigationError('Could not update mute setting');
      return false;
    }
    invalidateActivity();
    setChannels((prev) => prev.map((c) => (c.id === channel.id ? { ...c, muted } : c)));
    return true;
  };

  const handleMarkChannelUnread = async (channel: Channel): Promise<boolean> => {
    const res = await apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}/unread`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: currentUserId }),
    });
    if (!res.ok) {
      setNavigationError('Could not mark channel as unread');
      return false;
    }
    invalidateActivity();
    setChannels((prev) =>
      prev.map((c) =>
        c.id === channel.id
          ? { ...c, markedUnread: true, unreadCount: Math.max(1, c.unreadCount) }
          : c,
      ),
    );
    return true;
  };

  const handleCopyChannelLink = (channel: Channel): Promise<void> => {
    const url = buildChannelLink(
      channel.id,
      isTauriDesktop() ? AUTH_SERVER_HTTP : window.location.origin,
      SERVER_HTTP,
    );
    return writeClipboardText(url);
  };

  const handleSetChannelPlacement = async (
    channel: Channel,
    placement: { starred?: boolean; groupId?: string | null },
  ): Promise<boolean> => {
    const res = await apiFetch(
      `${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}/placement`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: currentUserId, ...placement }),
      },
    );
    if (!res.ok) {
      setNavigationError('Could not move channel');
      return false;
    }
    const data = (await res.json()) as { starred?: boolean; groupId?: string | null };
    setChannels((prev) =>
      prev.map((c) =>
        c.id === channel.id
          ? { ...c, starred: Boolean(data.starred), groupId: data.groupId || undefined }
          : c,
      ),
    );
    return true;
  };

  const handleCreateSidebarGroup = async () => {
    const name = newGroupName.trim();
    if (!name || creatingGroupPending) return;
    setCreatingGroupPending(true);
    try {
      const res = await apiFetch(`${SERVER_HTTP}/api/sidebar-groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: currentUserId, name }),
      });
      if (!res.ok) {
        setNavigationError('Could not create section');
        return;
      }
      const data = (await res.json()) as { group: SidebarGroup };
      setSidebarGroups((prev) => [...prev, data.group]);
      const target = createGroupTarget;
      setCreateGroupTarget(null);
      setNewGroupName('');
      if (target && target !== 'empty') {
        await handleSetChannelPlacement(target, { starred: false, groupId: data.group.id });
      }
    } finally {
      setCreatingGroupPending(false);
    }
  };

  const handleRenameSidebarGroup = async () => {
    if (!renameGroupTarget || renamingGroupPending) return;
    const name = renameGroupName.trim();
    if (!name) return;
    setRenamingGroupPending(true);
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/sidebar-groups/${encodeURIComponent(renameGroupTarget.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: currentUserId, name }),
        },
      );
      if (!res.ok) {
        setNavigationError('Could not rename section');
        return;
      }
      const data = (await res.json()) as { group: SidebarGroup };
      setSidebarGroups((prev) =>
        prev.map((g) => (g.id === data.group.id ? data.group : g)),
      );
      setRenameGroupTarget(null);
      setRenameGroupName('');
    } finally {
      setRenamingGroupPending(false);
    }
  };

  const openChannelSettings = (channel: Channel, trigger?: HTMLElement | null) => {
    const active = document.activeElement;
    const candidate =
      trigger ??
      (active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest('[role="menu"]')
        ? active
        : null);
    channelSettingsTriggerRef.current = candidate;
    setChannelSettingsTarget(channel);
    setChannelSettingsOpen(true);
    setSettingsName(isUntitledChannel(channel) ? '' : channel.name);
    setSettingsTopic(channel.topic || '');
    setSettingsReplyMode(channel.replyMode || 'follow_source');
    setSettingsMaxAgentMentionHops(
      typeof channel.maxAgentMentionHops === 'number'
        ? String(channel.maxAgentMentionHops)
        : 'default',
    );
    setSettingsError(null);
  };

  const closeChannelSettings = () => {
    setChannelSettingsOpen(false);
    setSettingsError(null);
  };

  const handleSaveChannelSettings = async () => {
    if (!channelSettingsOpen || !channelSettingsTarget || settingsPending) return;
    const isTargetUntitled = isUntitledChannel(channelSettingsTarget);
    const trimmedName = settingsName.trim();
    if (!isTargetUntitled && !trimmedName) {
      setSettingsError(t('chat:channel.nameRequired', 'Channel name is required'));
      return;
    }
    setSettingsPending(true);
    setSettingsError(null);
    try {
      const parsedRelayLimit =
        settingsMaxAgentMentionHops === 'default'
          ? null
          : Number.parseInt(settingsMaxAgentMentionHops, 10);
      const payload: {
        userId: string;
        name?: string;
        topic: string;
        replyMode: string;
        maxAgentMentionHops: number | null;
      } = {
        userId: currentUserId,
        topic: settingsTopic.trim(),
        replyMode: settingsReplyMode,
        maxAgentMentionHops:
          parsedRelayLimit !== null && Number.isInteger(parsedRelayLimit) && parsedRelayLimit >= 0
            ? parsedRelayLimit
            : null,
      };
      if (trimmedName) {
        payload.name = trimmedName;
      }
      const res = await apiFetch(
        `${SERVER_HTTP}/api/channels/${encodeURIComponent(channelSettingsTarget.id)}/settings`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        setSettingsError(
          err?.error || t('chat:channel.settingsUpdateFailed', 'Could not update channel settings'),
        );
        return;
      }
      const data = (await res.json()) as { channel: Channel };
      setChannels((prev) =>
        prev.map((c) => (c.id === data.channel.id ? { ...c, ...data.channel } : c)),
      );
      closeChannelSettings();
    } finally {
      setSettingsPending(false);
    }
  };

  const handleDeleteSidebarGroup = async (groupId: string) => {
    const res = await apiFetch(
      `${SERVER_HTTP}/api/sidebar-groups/${encodeURIComponent(groupId)}?userId=${encodeURIComponent(currentUserId)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) {
      setNavigationError('Could not delete section');
      return;
    }
    setSidebarGroups((prev) => prev.filter((g) => g.id !== groupId));
    setChannels((prev) =>
      prev.map((c) => (c.groupId === groupId ? { ...c, groupId: undefined } : c)),
    );
  };

  const handleSetChannelArchived = async (channel: Channel, archived: boolean): Promise<boolean> => {
    setChannelLifecyclePending(true);
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}/archive`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: currentUserId, archived }),
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        setNavigationError(err?.error || 'Could not update channel archive state');
        return false;
      }
      invalidateActivity();
      setChannels((prev) => {
        const next = prev.map((c) => (c.id === channel.id ? { ...c, archived } : c));
        if (archived && activeChannelId === channel.id) {
          const fallback = next.find((c) => !c.archived && c.id !== channel.id);
          if (fallback) setActiveChannelId(fallback.id);
        }
        return next;
      });
      setChannelLifecycleDialog(null);
      return true;
    } finally {
      setChannelLifecyclePending(false);
    }
  };

  const handleDeleteChannel = async (channel: Channel) => {
    setChannelLifecyclePending(true);
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}?userId=${encodeURIComponent(currentUserId)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        setNavigationError(err?.error || 'Could not delete channel');
        return;
      }
      invalidateActivity();
      historyCache.remove(channel.id);
      setChannels((prev) => {
        const remaining = prev.filter((c) => c.id !== channel.id);
        if (activeChannelId === channel.id) {
          const fallback = remaining.find((c) => !c.archived) || remaining[0];
          setActiveChannelId(fallback?.id || '');
        }
        return remaining;
      });
      setChannelLifecycleDialog(null);
    } finally {
      setChannelLifecyclePending(false);
    }
  };

  const handleLeaveChannel = async (channel: Channel) => {
    setChannelLifecyclePending(true);
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}/members`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: currentUserId }),
        },
      );
      if (!res.ok) {
        setNavigationError('Could not leave channel');
        return;
      }
      invalidateActivity();
      historyCache.remove(channel.id);
      setChannels((prev) => {
        const remaining = prev.filter((c) => c.id !== channel.id);
        if (activeChannelId === channel.id) {
          const fallback = remaining.find((c) => !c.archived) || remaining[0];
          setActiveChannelId(fallback?.id || '');
        }
        return remaining;
      });
      setChannelLifecycleDialog(null);
    } finally {
      setChannelLifecyclePending(false);
    }
  };

  const handleCloseDm = async (channel: Channel): Promise<boolean> => {
    const res = await apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(channel.id)}/hide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: currentUserId, hidden: true }),
    });
    if (!res.ok) {
      setNavigationError('Could not close conversation');
      return false;
    }
    invalidateActivity();
    historyCache.remove(channel.id);
    setChannels((prev) => {
      const remaining = prev.filter((c) => c.id !== channel.id);
      if (activeChannelId === channel.id) {
        const fallback = remaining.find((c) => !c.archived) || remaining[0];
        setActiveChannelId(fallback?.id || '');
      }
      return remaining;
    });
    return true;
  };

  const openChannel = (channelId: string, options?: { syncUrl?: boolean; preserveAgent?: boolean }) => {
    jumpSequence.current++;
    setResolvingLink(false);
    setMobileNavOpen(false);
    setJumpTarget(null);
    setMessageFocus(null);
    setNavigationError(null);
    setActiveChannelId(channelId);
    if (!options?.preserveAgent) setSelectedAgentProfileId(null);
    setShowPinsPanel(false);
    setShowSchedulesPanel(false);
    setTerminalSessionId(null);
    if (options?.syncUrl !== false) visit('messages', channelId);
  };

  const openMessage = (message: Message, openThread = false) => {
    setMobileNavOpen(false);
    setNavigationError(null);
    setSelectedAgentProfileId(null);
    setTerminalSessionId(null);
    setShowPinsPanel(false);
    setShowSchedulesPanel(false);
    visit('messages', message.channelId, message.id);
    setJumpTarget({ message, sequence: ++jumpSequence.current, openThread });
    setActiveChannelId(message.channelId);
  };

  const openMessageById = useCallback(
    (channelId: string, messageId: string) => {
      void apiFetch(
        `${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}?userId=${encodeURIComponent(currentUserId)}`,
      )
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { message?: Message } | null) => {
          if (data?.message) {
            openMessage(data.message);
          } else {
            openChannel(channelId);
          }
        })
        .catch(() => {
          openChannel(channelId);
        });
    },
    [currentUserId],
  );

  useEffect(() => {
    setActiveChannelRunningSchedules([]);
    setActiveChannelSchedulesCount(0);
  }, [activeChannelId]);

  useEffect(() => {
    if (!activeChannelId) {
      setActiveChannelSchedulesCount(0);
      setActiveChannelRunningSchedules([]);
      return;
    }
    if (page !== 'messages') return;
    const controller = new AbortController();
    void apiFetch(
      `${SERVER_HTTP}/api/channels/${encodeURIComponent(activeChannelId)}/schedules`,
      { signal: controller.signal },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { schedules?: AgentSchedule[] } | null) => {
        if (controller.signal.aborted || !data?.schedules) return;
        const rows = data.schedules;
        setActiveChannelSchedulesCount(
          rows.filter((s) => s.enabled || s.lastRunStatus === 'running').length,
        );
        const running = rows.filter((s) => s.lastRunStatus === 'running');
        setActiveChannelRunningSchedules(running);
        if (running.some((s) => Boolean(s.runningProgress))) {
          setScheduleProgressById((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const s of running) {
              if (s.runningProgress && !next[s.id]) {
                next[s.id] = s.runningProgress;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
      })
      .catch(() => {
        // Ignore badge refresh errors
      });
    return () => controller.abort();
  }, [activeChannelId, page, scheduleRevision]);

  const guardAgentLeave = (proceed: () => void) => {
    if (selectedAgentProfileId && agentPanelDirty) {
      setPendingAgentLeave({ proceed });
      return;
    }
    proceed();
  };

  const openPage = (next: WorkspacePage) => {
    const targetPage: WorkspacePage = next === 'workshop' && !workshopEnabled ? 'messages' : next;
    setMobileNavOpen(false);
    if (targetPage === 'agents') preloadAgents();
    else if (targetPage === 'workshop') preloadWorkshop();
    else if (targetPage === 'activity') preloadActivity();
    if (page === targetPage && !selectedAgentProfileId && !terminalSessionId && !showPinsPanel && !showSchedulesPanel) return;
    guardAgentLeave(() => {
      setShowPinsPanel(false);
      setShowSchedulesPanel(false);
      setSelectedAgentProfileId(null);
      setTerminalSessionId(null);
      setJumpTarget(null);
      jumpSequence.current++;
      setResolvingLink(false);
      if (targetPage === 'workshop') {
        setWorkshopRouteTarget({ installationId: null, pluginId: null, botId: null });
      }
      visit(targetPage, activeChannelId);
    });
  };

  const openWorkshopTarget = (target: {
    installationId?: string | null;
    pluginId?: string | null;
    botId?: string | null;
  }) => {
    if (!workshopEnabled) return;
    setMobileNavOpen(false);
    guardAgentLeave(() => {
      setShowPinsPanel(false);
      setShowSchedulesPanel(false);
      setSelectedAgentProfileId(null);
      setTerminalSessionId(null);
      setJumpTarget(null);
      jumpSequence.current++;
      setResolvingLink(false);
      const nextTarget = {
        installationId: target.installationId ?? null,
        pluginId: target.pluginId ?? null,
        botId: target.botId ?? null,
      };
      setWorkshopRouteTarget(nextTarget);
      visit('workshop', activeChannelId, undefined, false, null, {
        installationId: nextTarget.installationId,
        pluginId: nextTarget.pluginId,
      });
    });
  };

  const closePins = () => {
    setShowPinsPanel(false);
    pinsButton.current?.focus({ preventScroll: true });
  };

  const closeAgentProfile = useCallback((returnFocus = true) => {
    const closingId = selectedAgentProfileId;
    const activeEl = document.activeElement;
    const panelEl = document.querySelector('aside[aria-label="Agent details"]');
    const shouldRestoreFocus =
      returnFocus &&
      Boolean(closingId) &&
      (activeEl === document.body || (panelEl !== null && panelEl.contains(activeEl)));
    setSelectedAgentProfileId(null);
    if (page === 'agents') {
      visit('agents', activeChannelId, undefined, false, null);
    }
    if (shouldRestoreFocus && closingId) {
      requestAnimationFrame(() => {
        document
          .querySelector<HTMLElement>(`button[data-agent="${CSS.escape(closingId)}"]`)
          ?.focus();
      });
    }
  }, [selectedAgentProfileId, page, activeChannelId, visit]);

  const handleSelectAgentFromPage = (nextId: string | null) => {
    if (nextId === selectedAgentProfileId) return;
    guardAgentLeave(() => {
      if (nextId === null) {
        closeAgentProfile(true);
      } else {
        openAgentProfile(nextId);
      }
    });
  };

  const startAgentPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = agentPanelWidth;
    setAgentPanelResizing(true);
    let latest = startWidth;
    const onMove = (moveEvent: PointerEvent) => {
      latest = Math.max(320, Math.min(680, Math.round(startWidth + (startX - moveEvent.clientX))));
      setAgentPanelWidth(latest);
    };
    const onUp = () => {
      setAgentPanelResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        localStorage.setItem('bubai:agent-panel-width', String(latest));
      } catch {
        // Ignore storage errors
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const openAgentProfile = (agentId: string) => {
    setMobileNavOpen(false);
    setTerminalSessionId(null);
    setTerminalReturnAgentId(null);
    setShowPinsPanel(false);
    setShowSchedulesPanel(false);
    setSelectedAgentProfileId(agentId);
    if (page === 'agents') {
      visit('agents', activeChannelId, undefined, false, agentId);
    }
  };

  const openTerminalSession = (
    sessionId: string,
    context?: { agentId?: string; channelId?: string },
  ) => {
    guardAgentLeave(() => {
      setSelectedAgentProfileId(null);
      setShowPinsPanel(false);
      setShowSchedulesPanel(false);
      setSessionHistory(null);
      setTerminalReturnAgentId(context?.agentId ?? null);
      setTerminalSessionId(sessionId);
    });
  };

  const handleUploadFile = async (file: File): Promise<UploadedAttachment | null> => {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const mime = (file.type || '').toLowerCase();
    const mimeGroup: 'image' | 'video' | 'audio' | 'file' = mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'file';
    const form = new FormData();
    if (activeChannelId) form.append('channelId', activeChannelId);
    form.append('file', file);
    try {
      const res = await apiFetch(`${SERVER_HTTP}/api/uploads`, {
        method: 'POST',
        body: form,
      });
      const durationMs = Math.max(
        0,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt),
      );
      if (!res.ok) {
        const parsedErr = await parseQuotaErrorResponse(res, `Upload failed (HTTP ${res.status})`);
        if (parsedErr.isQuota) {
          setQuotaErrorBanner({ message: parsedErr.message, resource: parsedErr.resource });
        }
        trackEvent('media_upload_completed', {
          mime_group: mimeGroup,
          size_bytes: file.size,
          duration_ms: durationMs,
          ok: false,
          error_code: `http_${res.status}`,
        });
        return null;
      }
      setQuotaErrorBanner(null);
      const data = (await res.json()) as { attachment?: UploadedAttachment };
      const attachment = data.attachment || null;
      trackEvent('media_upload_completed', {
        mime_group: mimeGroup,
        size_bytes: file.size,
        duration_ms: durationMs,
        ok: Boolean(attachment),
        ...(attachment ? {} : { error_code: 'empty_attachment' }),
      });
      return attachment;
    } catch {
      const durationMs = Math.max(
        0,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt),
      );
      trackEvent('media_upload_completed', {
        mime_group: mimeGroup,
        size_bytes: file.size,
        duration_ms: durationMs,
        ok: false,
        error_code: 'network_error',
      });
      return null;
    }
  };

  const visibleReads = useMemo(() => new VisibleReadQueue(async (channelId, rows, signal) => {
    const previous = channelsRef.current.find(c => c.id === channelId);
    if (!previous) return;
    const response = await apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/read-visible`, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: currentUserId, messages: rows }),
    });
    if (response.status >= 400 && response.status < 500 && response.status !== 429) return;
    if (!response.ok) throw new Error('Could not acknowledge visible messages');
    const result = await response.json() as ChannelUnreadSummary & { acknowledgedIds: string[] };
    if (signal.aborted) return;
    const accepted = new Set(result.acknowledgedIds);
    if (accepted.size) invalidateActivity();
    for (const row of rows) {
      const root = liveUnreadRoots.current.get(row.id);
      if (root && root.activityAt <= row.activityAt && accepted.has(row.id)) liveUnreadRoots.current.delete(row.id);
    }
    const unchanged = (c: Channel) =>
      c.lastReadAt === previous.lastReadAt && c.markedUnread === previous.markedUnread &&
      c.unreadCount === previous.unreadCount && c.mentionCount === previous.mentionCount;
    const latest = channelsRef.current.find(c => c.id === channelId);
    if (!latest) return;
    // A concurrent push or manual mark-read can invalidate the counters in this
    // response. An idempotent retry obtains the current counts without losing either.
    if (!unchanged(latest)) throw new Error('Unread state changed during acknowledgement');
    setChannels(list => list.map(c => c.id === channelId && unchanged(c) ? {
      ...c, unreadCount: result.unreadCount, mentionCount: result.mentionCount,
      markedUnread: result.markedUnread, firstUnreadMessageId: result.firstUnreadMessageId,
    } : c));
  }), [currentUserId, invalidateActivity]);
  useEffect(() => () => visibleReads.clear(), [visibleReads]);

  const markVisibleMessagesRead = useCallback((channelId: string, rows: readonly Message[]) => {
    if (!messagesActiveRef.current || !currentUserId || channelRef.current !== channelId || document.visibilityState !== 'visible') return;
    const channel = channelsRef.current.find(c => c.id === channelId);
    if (!channel) return;
    const receipts = rows.filter(row => row.channelId === channelId && !row.threadId &&
      !(row.senderRole === 'human' && row.senderId === currentUserId)).map(row => ({
        id: row.id, activityAt: row.card?.status === 'completed' ? row.updatedAt ?? row.createdAt : row.createdAt,
      })).filter(row => channel.markedUnread || row.activityAt > (channel.lastReadAt ?? 0));
    visibleReads.observe(channelId, receipts, channel.markedUnread);
  }, [currentUserId, visibleReads]);

  const handleVisibleMessages = useCallback((ids: string[]) => {
    if (channelRef.current !== activeChannelId) return;
    const visible = new Set(ids);
    markVisibleMessagesRead(activeChannelId, channelHistory.snapshot().messages.filter(row => visible.has(row.id)));
  }, [activeChannelId, channelHistory, markVisibleMessagesRead]);

  const handleLoadOlder = async () => {
    if (!activeChannelId || loadingMore || jumpTarget) return;
    try {
      await channelHistory.older(readPageFor(activeChannelId));
    } catch {
      if (channelRef.current === activeChannelId) setNavigationError('Could not load older messages');
    }
  };

  const startOutboxDelivery = useCallback((entry: OutboxMessage, ws?: WebSocket) => new Promise<void>((resolve) => {
    const { messageId, channelId, threadId, replyToId, shareToChannel, content, attachments, mentions } = entry;
    let receiptTimer: ReturnType<typeof setTimeout> | undefined;
    let lookupTimer: ReturnType<typeof setTimeout> | undefined;
    let recheckTimer: ReturnType<typeof setTimeout> | undefined;
    let lookup: AbortController | undefined;
    let recheck = 0;
    let finished = false;

    const finish = (status?: OutboxStatus, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(receiptTimer);
      clearTimeout(lookupTimer);
      clearTimeout(recheckTimer);
      lookup?.abort();
      pendingSends.current.delete(messageId);
      // Keep a retry queued from another tab while this attempt winds down.
      if (status && outbox.get(messageId)?.status !== 'queued') outbox.update(messageId, status, error);
      resolve();
    };

    const checkDelivery = async () => {
      if (finished || lookup) return;
      const stored = outbox.get(messageId);
      if (!stored || stored.status === 'queued') {
        finish();
        return;
      }
      clearTimeout(recheckTimer);
      const request = new AbortController();
      lookup = request;
      const lookupEnded = () => {
        clearTimeout(lookupTimer);
        request.abort();
        lookup = undefined;
        // After an early disconnect, allow the initial delivery window to
        // elapse before concluding that a commit could not be confirmed.
        if (receiptTimer) return;
        const current = outbox.get(messageId);
        if (!current || current.status === 'queued') {
          finish();
          return;
        }
        if (current.status === 'sending') outbox.update(messageId, 'unconfirmed');
        const delay = MESSAGE_CONFIRMATION_RECHECK_DELAYS_MS[recheck++];
        if (delay === undefined) finish('unconfirmed');
        else recheckTimer = setTimeout(() => void checkDelivery(), delay);
      };
      lookupTimer = setTimeout(lookupEnded, MESSAGE_CONFIRMATION_LOOKUP_TIMEOUT_MS);
      try {
        const response = await apiFetch(
          `${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}?userId=${encodeURIComponent(currentUserId)}`,
          { signal: request.signal, cache: 'no-store' },
        );
        if (response.ok) {
          const { message } = await response.json() as { message?: Message };
          if (!request.signal.aborted && message && matchesOutgoingMessage(entry, message, currentUserId)) {
            const viewingThread = Boolean(threadId) && channelRef.current === channelId &&
              activeThreadRootRef.current === threadId;
            addCreatedMessage(message, false, viewingThread);
            finish();
            outbox.confirm(messageId);
            autoRetriedOutboxIds.current.delete(messageId);
            if (shareToChannel) {
              const history = historyCache.peek(channelId);
              history?.invalidate();
              void history?.refresh(readPageFor(channelId));
            }
            return;
          }
        } else if (response.status === 404 && !autoRetriedOutboxIds.current.has(messageId)) {
          // Server definitively confirmed this messageId was not persisted (e.g. dropped mid-deploy);
          // automatically re-queue once so the outbox worker resends seamlessly when WS is open.
          autoRetriedOutboxIds.current.add(messageId);
          finish();
          outbox.update(messageId, 'queued');
          return;
        }
      } catch {
        // The message remains in the outbox and can still be confirmed by history.
      }
      if (!request.signal.aborted) lookupEnded();
    };

    pendingSends.current.set(messageId, { finish, checkDelivery });
    if (!ws) {
      // A previous page already tried to send this ID. Look for the saved row
      // first; a missing receipt alone does not start another send.
      void checkDelivery();
      return;
    }

    outbox.update(messageId, 'sending');
    receiptTimer = setTimeout(() => {
      receiptTimer = undefined;
      if (outbox.get(messageId)?.status === 'sending') outbox.update(messageId, 'unconfirmed');
      void checkDelivery();
    }, MESSAGE_SEND_TIMEOUT_MS);
    try {
      ws.send(JSON.stringify({
        type: 'message.send',
        payload: {
          messageId, channelId, senderId: currentUserId, content, threadId, replyToId, shareToChannel,
          attachments: attachments.length > 0 ? attachments : undefined,
          mentions: mentions && mentions.length > 0 ? mentions : undefined,
        },
      }));
    } catch {
      finish('failed', 'Could not send this message.');
    }
  }), [addCreatedMessage, currentUserId, historyCache, outbox, readPageFor]);

  const outboxWorker = useRef<{ signal: AbortSignal; scheduled: Set<string> } | null>(null);
  const autoRetriedOutboxIds = useRef(new Set<string>());
  useEffect(() => {
    const controller = new AbortController();
    outboxWorker.current = { signal: controller.signal, scheduled: new Set() };
    return () => {
      controller.abort();
      outboxWorker.current = null;
    };
  }, [outbox]);

  useEffect(() => {
    const worker = outboxWorker.current;
    if (!worker || !wsConnected || !currentUserId) return;
    const { signal, scheduled } = worker;

    const schedule = (id: string) => {
      if (signal.aborted || scheduled.has(id)) return;
      scheduled.add(id);
      const attempt = async () => {
        const ws = wsRef.current;
        if (signal.aborted || ws?.readyState !== WebSocket.OPEN) return;
        const entry = outbox.get(id);
        if (!entry || pendingSends.current.has(id)) return;
        if (entry.status === 'queued') await startOutboxDelivery(entry, ws);
        else if (entry.status === 'sending' || entry.status === 'unconfirmed') await startOutboxDelivery(entry);
      };
      const run = navigator.locks
        ? navigator.locks.request(`bubai-message-send:${outboxScope}:${id}`, { signal }, attempt)
        : attempt();
      void run.then(() => {
        scheduled.delete(id);
        if (wsRef.current?.readyState === WebSocket.OPEN && outbox.get(id)?.status === 'queued') schedule(id);
      }, () => {
        scheduled.delete(id);
      });
    };

    for (const entry of outgoing) {
      if (
        entry.status === 'queued' ||
        entry.status === 'sending' ||
        (entry.status === 'unconfirmed' && !autoRetriedOutboxIds.current.has(entry.messageId))
      ) {
        schedule(entry.messageId);
      }
    }
  }, [currentUserId, outbox, outboxScope, outgoing, startOutboxDelivery, wsConnected]);

  const retryMessageDelivery = (messageId: string) => {
    const entry = outbox.get(messageId);
    if (!entry || (entry.status !== 'unconfirmed' && entry.status !== 'failed')) return;
    autoRetriedOutboxIds.current.delete(messageId);
    pendingSends.current.get(messageId)?.finish();
    outbox.update(messageId, 'queued');
    wsReconnectRef.current?.();
  };

  useEffect(() => {
    setMentionInviteDialog((current) => {
      if (current && current.channelId !== activeChannelId) {
        current.resolve('cancel');
        return null;
      }
      return current;
    });
    setMentionInvitePending(false);
    setMentionInviteError(null);
  }, [activeChannelId]);

  const handleSendMessage = async (
    content: string,
    attachments: UploadedAttachment[],
    messageId: string,
    mentions?: MessageMention[],
    threadId?: string,
    replyToId?: string,
    share?: boolean,
  ): Promise<boolean | void> => {
    if (!activeChannelId) throw new Error('Select a channel to send this message.');
    if (activeChannel?.archived) throw new Error('This channel is archived.');

    const targetChannelId = activeChannelId;
    if (activeChannel?.kind === 'channel') {
      const currentMemberIds = new Set<string>();
      if (membersLoadedChannelId === targetChannelId) {
        for (const m of channelMembersList) {
          if (m.userId) currentMemberIds.add(m.userId);
          if (m.agentId) currentMemberIds.add(m.agentId);
        }
      } else if (activeChannel.memberIds) {
        for (const id of activeChannel.memberIds) {
          if (id) currentMemberIds.add(id);
        }
      }

      const nonMemberAgents = findMentionedNonMemberAgents(content, participants, currentMemberIds, mentions);
      if (nonMemberAgents.length > 0) {
        setMentionInviteError(null);
        setMentionInvitePending(false);
        const decision = await new Promise<'invite' | 'send-only' | 'cancel'>((resolve) => {
          setMentionInviteDialog({
            channelId: targetChannelId,
            channelName: getChannelDisplayName(activeChannel, t),
            isUntitled: isUntitledChannel(activeChannel),
            agents: nonMemberAgents,
            resolve,
          });
        });

        if (decision === 'cancel' || channelRef.current !== targetChannelId) {
          return false;
        }
      }
    }

    const channelVisibility =
      activeChannel?.kind === 'dm'
        ? (activeChannel.memberIds?.length ?? 0) > 2
          ? 'group_dm'
          : 'dm'
        : 'public';
    const mentionsAgent = Boolean(
      mentions?.some(
        (m) => m.role === 'agent' || participants.some((p) => p.id === m.id && p.role === 'agent'),
      ),
    );
    trackEvent('message_sent', {
      channel_visibility: channelVisibility,
      has_attachments: attachments.length > 0,
      attachment_count: attachments.length,
      mentions_agent: mentionsAgent,
    });

    outbox.enqueue({
      messageId,
      channelId: targetChannelId,
      threadId,
      replyToId,
      shareToChannel: share || undefined,
      content,
      attachments,
      mentions: mentions && mentions.length > 0 ? mentions : undefined,
      createdAt: Date.now(),
    });
    wsReconnectRef.current?.();
  };

  const handleSendThreadReply = async (
    content: string,
    attachments: UploadedAttachment[],
    messageId: string,
    replyToId?: string,
    share?: boolean,
    mentions?: MessageMention[],
  ): Promise<boolean | void> => {
    if (!activeThreadRootId) throw new Error('Open the thread to send this reply.');
    return handleSendMessage(content, attachments, messageId, mentions, activeThreadRootId, replyToId, share);
  };

  const handleTogglePin = async (msg: Message) => {
    const endpoint = `${SERVER_HTTP}/api/channels/${encodeURIComponent(msg.channelId)}/pins`;
    const response = msg.pinned
      ? await apiFetch(`${endpoint}/${encodeURIComponent(msg.id)}`, { method: 'DELETE' })
      : await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: msg.id, userId: currentUserId }),
      });
    if (!response.ok) throw new Error(msg.pinned ? 'Could not unpin message' : 'Could not pin message');
    const data = (await response.json()) as { pins: Message[] };
    if (channelRef.current === msg.channelId) applyPins(data.pins);
  };

  const handleSaveEdit = async (messageId: string) => {
    const content = editingDraft.trim();
    if (!content) return;
    await apiFetch(`${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    setEditingMessageId(null);
    setEditingDraft('');
  };

  const handleDeleteMessage = async (messageId: string) => {
    await apiFetch(`${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
    });
  };

  const handleToggleReaction = async (messageId: string, emoji: string) => {
    await apiFetch(`${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: currentUserId, emoji }),
    });
  };

  const handleRetryAgentTurn = async (messageId: string) => {
    try {
      const res = await apiFetch(`${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}/retry`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
        console.warn('[Web] Retry agent turn failed:', body?.message || body?.error || res.statusText);
      }
    } catch (error) {
      console.warn('[Web] Retry agent turn error:', error);
    }
  };

  const handleContinueMentionRelay = async (messageId: string) => {
    const res = await apiFetch(
      `${SERVER_HTTP}/api/messages/${encodeURIComponent(messageId)}/continue-relay`,
      { method: 'POST' },
    );
    const body = (await res.json().catch(() => null)) as {
      message?: Message | string;
      error?: string;
    } | null;
    if (!res.ok) {
      const errMsg =
        (typeof body?.message === 'string' && body.message) ||
        body?.error ||
        t('chat:mentionRelay.continueFailed', 'Could not resume agent relay. Please try again.');
      throw new Error(errMsg);
    }
    if (body?.message && typeof body.message === 'object') {
      const updated = body.message as Message;
      const patchRow = (row: Message) => applyMessageEdit(row, updated);
      updateRows(updated.channelId, (prev) => {
        if (updated.threadId) {
          return prev.map((root) =>
            root.id === updated.threadId && root.replyPreviews
              ? {
                  ...root,
                  replyPreviews: applyMessageEditInOrder(root.replyPreviews, updated).slice(
                    -THREAD_REPLY_PREVIEW_LIMIT,
                  ),
                }
              : root,
          );
        }
        return applyMessageEditInOrder(prev, updated);
      });
      setThreadReplies((prev) => applyMessageEditInOrder(prev, updated));
      setThreadRoot((prev) => (prev ? patchRow(prev) : prev));
      setThreadQuotedMessages((prev) =>
        prev.some((q) => q.id === updated.id) ? prev.map(patchRow) : prev,
      );
    }
  };

  const handleFetchRawThread = useCallback(
    (
      messageId: string,
      options?: { download?: boolean; fallbackCliId?: string; fallbackSessionId?: string },
    ) =>
      fetchMessageRawThread({
        serverHttp: SERVER_HTTP,
        messageId,
        userId: currentUserId,
        download: options?.download,
        fallbackCliId: options?.fallbackCliId,
        fallbackSessionId: options?.fallbackSessionId,
      }),
    [currentUserId],
  );

  const handleOpenDm = async (target: Participant, draftPrompt?: string) => {
    const res = await apiFetch(`${SERVER_HTTP}/api/dms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: currentUserId,
        targetId: target.id,
        targetRole: target.role,
        targetName: target.name,
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as { channel: Channel };
      if (draftPrompt) {
        seedSavedComposerDraft(JSON.stringify([currentUserId, data.channel.id]), draftPrompt);
      }
      setChannels((prev) =>
        prev.some((c) => c.id === data.channel.id) ? prev : [...prev, data.channel],
      );
      openChannel(data.channel.id);
      return true;
    }
    return false;
  };

  const changeChannelMember = async (
    method: 'POST' | 'DELETE',
    member: { userId?: string; agentId?: string; autoReply?: boolean },
  ) => {
    const channelId = activeChannelId;
    if (!channelId) return;
    const response = await apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/members`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(member),
    });
    if (!response.ok) throw new Error('Could not update channel members');
    if (channelRef.current === channelId) setMembersRevision((revision) => revision + 1);
  };

  const handleSessionAction = async (op: 'restart' | 'resume' | 'close') => {
    if (!terminalSessionId) return;
    setSessionActionBusy(op);
    try {
      await apiFetch(
        `${SERVER_HTTP}/api/sessions/${encodeURIComponent(terminalSessionId)}/${op}`,
        { method: 'POST' },
      );
      if (op === 'close') {
        setTerminalSessionId((current) => current === terminalSessionId ? null : current);
      }
    } finally {
      setSessionActionBusy(null);
    }
  };

  const handleLoadSessionHistory = async () => {
    if (!terminalSessionId) return;
    if (activeSessionHistory) {
      setSessionHistory(null);
      return;
    }

    const request = { sessionId: terminalSessionId, content: null };
    setSessionHistory(request);
    let content: string;
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/sessions/${encodeURIComponent(terminalSessionId)}/history`,
      );
      content = JSON.stringify(await res.json(), null, 2);
    } catch {
      content = t('agents:session.historyLoadFailed', 'Could not load Botmux session history.');
    }
    setSessionHistory((current) => current === request ? { ...request, content } : current);
  };

  const handleAnswerAsk = async (ask: BotmuxPendingAsk, optionKey: string) => {
    const currentHuman = humans.find((h) => h.id === currentUserId);
    setAnsweringAsks(current => new Set(current).add(ask.askId));
    try {
      const response = await apiFetch(`${SERVER_HTTP}/api/asks/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          askId: ask.askId,
          larkAppId: ask.larkAppId,
          selections: [[optionKey]],
          by: currentHuman?.name || currentUserId,
        }),
      });
      if (!response.ok) {
        throw new Error(
          (await response.json().catch(() => null))?.error ||
            t('agents:approvals.submitFailed', 'Failed to submit confirmation'),
        );
      }
      if (ask.permissionOwnerId) setAsks(current => current.filter(item => item.askId !== ask.askId));
    } catch (error) {
      setNavigationError(
        error instanceof Error
          ? error.message
          : t('agents:approvals.submitFailed', 'Failed to submit confirmation'),
      );
    } finally {
      setAnsweringAsks(current => {
        const remaining = new Set(current);
        remaining.delete(ask.askId);
        return remaining;
      });
    }
  };

  const sidebarChannelRow = (ch: Channel, sectionTitle: string) => {
    const display = displayChannel(ch);
    const keys = ch.kind === 'dm' ? ch.dmKey?.split('|').filter(key => key !== 'u:' + currentUserId) : undefined;
    const peer = keys?.length === 1 ? participants.find(p => keys[0] === (p.role === 'agent' ? 'a:' : 'u:') + p.id) : undefined;
    const icon = ch.kind === 'dm' && ch.dmKey === selfDmKey ? <ChatCircleIcon size={16} /> : ch.kind === 'dm'
      ? <Avatar size="tiny" src={peer?.avatarUrl} alt="" fallback={display.topic || display.name} />
      : undefined;
    return <SidebarChannelRow key={ch.id} channel={display} icon={icon} selected={page === 'messages' && ch.id === activeChannelId}
      currentUserId={currentUserId} sidebarGroups={sidebarGroups} sectionTitle={sectionTitle}
      isWorking={workingChannelIds.has(ch.id)} onOpen={() => openChannel(ch.id)}
      onToggleMute={muted => void handleToggleChannelMute(ch, muted)} onMarkRead={() => markChannelRead(ch.id, currentUserId, true)}
      onMarkUnread={() => void handleMarkChannelUnread(ch)} onCopyLink={() => handleCopyChannelLink(ch)}
      onSetPlacement={placement => void handleSetChannelPlacement(ch, placement)}
      onRequestCreateGroup={() => { setCreateGroupTarget(ch); setNewGroupName(''); }}
      onOpenSettings={() => openChannelSettings(ch)}
      onRequestArchive={() => setChannelLifecycleDialog({ action: 'archive', channel: ch })}
      onRequestUnarchive={() => void handleSetChannelArchived(ch, false)}
      onRequestLeave={() => setChannelLifecycleDialog({ action: 'leave', channel: ch })}
      onRequestDelete={() => setChannelLifecycleDialog({ action: 'delete', channel: ch })}
      onCloseDm={() => void handleCloseDm(ch)} />;
  };
  const createChannelInstant = async (options?: {
    name?: string;
    targetSection?: string;
    toastOnSuccess?: boolean;
  }): Promise<boolean> => {
    if (creatingChannelInFlightRef.current || creatingChannelPending) return false;
    creatingChannelInFlightRef.current = true;
    setCreatingChannelPending(true);
    try {
      const trimmedName = options?.name?.trim();
      const bodyPayload: { userId: string; name?: string } = { userId: currentUserId };
      if (trimmedName) {
        bodyPayload.name = trimmedName;
      }
      const res = await apiFetch(`${SERVER_HTTP}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        notify(
          errData.error ||
            t('chat:channel.createFailedStatus', 'Failed to create ({status})', {
              status: res.status,
            }),
          'error',
        );
        return false;
      }
      const data = (await res.json()) as { channel: Channel };
      const createdChannel = data.channel;
      const targetSection = options?.targetSection ?? 'channels';
      const starred = targetSection === 'starred';
      const targetGroupId =
        targetSection !== 'channels' && targetSection !== 'starred' ? targetSection : null;

      setChannels((prev) =>
        prev.some((c) => c.id === createdChannel.id)
          ? prev.map((c) =>
              c.id === createdChannel.id
                ? { ...c, ...stripChannelUnreadFields(createdChannel) }
                : c,
            )
          : [...prev, createdChannel],
      );
      if (targetGroupId || starred) {
        await handleSetChannelPlacement(createdChannel, {
          starred,
          groupId: targetGroupId,
        });
      }
      sectionView.change(
        targetGroupId ? 'group:' + targetGroupId : starred ? 'starred' : 'channels',
        'collapsed',
        false,
      );
      openChannel(createdChannel.id);
      requestComposerFocus(createdChannel.id);
      if (options?.toastOnSuccess) {
        notify(
          isUntitledChannel(createdChannel)
            ? t('chat:slashCommands.newChannel.createdUntitled', 'Created a new channel')
            : t('chat:slashCommands.newChannel.created', 'Created #{name}', {
                name: createdChannel.name,
              }),
          'success',
        );
      }
      return true;
    } catch {
      notify(
        t('chat:channel.createNetworkError', 'Network error, failed to create channel'),
        'error',
      );
      return false;
    } finally {
      creatingChannelInFlightRef.current = false;
      setCreatingChannelPending(false);
    }
  };

  const unreadThreadsInChannel = useMemo(
    () => messages.filter((m) => (m.unreadReplyCount ?? 0) > 0),
    [messages],
  );

  const detailPane = showSchedulesPanel && activeChannel
      ? 'schedules'
      : showPinsPanel && activeChannel
        ? 'pins'
      : selectedAgentProfileId
        ? 'agent'
        : terminalSessionId
          ? 'terminal'
          : undefined;

  const asksForReply = (reply: Message) => asks.filter(ask =>
    (!ask.permissionOwnerId || isPermissionAskFor(ask, currentUserId, reply.channelId, reply.threadId)) &&
    ask.sessionId && ask.larkAppId === reply.senderId &&
    (ask.sessionId === reply.id || ask.sessionId === reply.botmuxSessionId) &&
    (reply.card?.status === 'running' || reply.card?.status === 'waiting_approval'));
  const threadAsks = new Set(activeThreadRootId ? threadReplies.flatMap(asksForReply) : []);
  const channelAsks = asks.filter(ask => ask.permissionOwnerId
    ? isPermissionAskFor(ask, currentUserId, activeChannelId)
    : !threadAsks.has(ask));
  const renderAsk = (ask: BotmuxPendingAsk) => {
    const firstQ = ask.questions?.[0];
    return (
      <div
        key={ask.askId}
        data-ask-id={ask.askId}
        style={{
          padding: '10px 12px',
          borderRadius: 'var(--radius-md, 8px)',
          border: '1px solid var(--border-standard)',
          background: 'var(--surface-inset-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div style={{ minWidth: 0, maxWidth: '100%' }}>
          <div className="text-label text-primary">
            {t('agents:approvals.waitingForConfirmation', '{bot} · Waiting for confirmation', {
              bot: ask.botName || ask.larkAppId,
            })}
          </div>
          <div className="text-caption text-secondary" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {firstQ?.question || ask.prompt || ask.title || ask.askId}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
          {(
            firstQ?.options ?? (ask.permissionOwnerId ? [] : [
              { key: 'approve', label: t('agents:approvals.approve', 'Approve') },
              { key: 'reject', label: t('agents:approvals.reject', 'Reject') },
            ])
          ).map((opt) => (
            <Button
              key={opt.key}
              variant="outline"
              size="sm"
              disabled={answeringAsks.has(ask.askId)}
              onClick={() => void handleAnswerAsk(ask, opt.key)}
            >
              {opt.label}
            </Button>
          ))}
        </div>
      </div>
    );
  };

  const slashTranslate = useCallback(
    (key: string, defaultValue: string, options?: Record<string, unknown>) =>
      String(t(key, { defaultValue, ...options })),
    [t],
  );

  const slashNotify = useCallback(
    (text: string, tone: 'success' | 'error' | 'info' = 'info') => {
      notify(text, tone);
    },
    [notify],
  );

  const findFullChannel = (target: SlashCommandChannel): Channel | undefined =>
    channelsRef.current.find((item) => item.id === target.id);

  const createChannelDirect = (name?: string): Promise<boolean> =>
    createChannelInstant({ name, targetSection: 'channels', toastOnSuccess: true });

  const updateChannelSettingsDirect = async (
    target: SlashCommandChannel,
    patch: { name?: string; topic?: string },
    successMessage: string,
    failMessage: string,
  ): Promise<boolean> => {
    const full = findFullChannel(target);
    const currentTopic = full?.topic ?? target.topic ?? '';
    const replyMode = full?.replyMode ?? target.replyMode ?? 'follow_source';
    const payload: {
      userId: string;
      name?: string;
      topic: string;
      replyMode: string;
    } = {
      userId: currentUserId,
      topic: patch.topic ?? currentTopic,
      replyMode,
    };
    if (patch.name !== undefined) {
      payload.name = patch.name;
    }
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/channels/${encodeURIComponent(target.id)}/settings`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        notify(err?.error || failMessage, 'error');
        return false;
      }
      const data = (await res.json()) as { channel: Channel };
      setChannels((prev) =>
        prev.map((c) => (c.id === data.channel.id ? { ...c, ...data.channel } : c)),
      );
      notify(successMessage, 'success');
      return true;
    } catch {
      notify(failMessage, 'error');
      return false;
    }
  };

  const createSidebarGroupDirect = async (name: string): Promise<boolean> => {
    try {
      const res = await apiFetch(`${SERVER_HTTP}/api/sidebar-groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: currentUserId, name }),
      });
      if (!res.ok) {
        notify(
          t('chat:slashCommands.newSection.failed', 'Could not create sidebar section'),
          'error',
        );
        return false;
      }
      const data = (await res.json()) as { group: SidebarGroup };
      setSidebarGroups((prev) => [...prev, data.group]);
      notify(
        t('chat:slashCommands.newSection.created', 'Created section "{name}"', {
          name: data.group.name,
        }),
        'success',
      );
      return true;
    } catch {
      notify(
        t('chat:slashCommands.newSection.failed', 'Could not create sidebar section'),
        'error',
      );
      return false;
    }
  };

  const addChannelMemberDirect = async (
    channelId: string,
    participant: SlashCommandParticipant,
  ): Promise<boolean> => {
    try {
      const res = await apiFetch(
        `${SERVER_HTTP}/api/channels/${encodeURIComponent(channelId)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            participant.role === 'agent'
              ? { agentId: participant.id }
              : { userId: participant.id },
          ),
        },
      );
      if (!res.ok) {
        const errData = (await res.json().catch(() => null)) as { error?: string } | null;
        notify(
          errData?.error ||
            t('chat:slashCommands.invite.failed', 'Could not add {name} to this channel', {
              name: participant.name,
            }),
          'error',
        );
        return false;
      }
      setChannels((prev) =>
        prev.map((ch) =>
          ch.id === channelId
            ? {
                ...ch,
                memberIds: Array.from(new Set([...(ch.memberIds ?? []), participant.id])),
              }
            : ch,
        ),
      );
      if (channelRef.current === channelId) {
        setMembersRevision((revision) => revision + 1);
      }
      notify(
        t('chat:slashCommands.invite.added', 'Added {name} to this channel', {
          name: participant.name,
        }),
        'success',
      );
      return true;
    } catch {
      notify(
        t('chat:slashCommands.invite.failed', 'Could not add {name} to this channel', {
          name: participant.name,
        }),
        'error',
      );
      return false;
    }
  };

  const slashCommandContext: SlashCommandBaseContext = {
    page,
    activeChannel,
    channels,
    participants,
    channelMembers: channelMembersList,
    currentUserId,
    isDesktop: isTauriDesktop(),
    workshopEnabled,
    isThreadOpen: Boolean(activeThreadRootId),
    sidebarOpen: isNarrow ? mobileNavOpen : sidebarOpen,
    archivedChannelsCount: archivedChannels.length,
    showArchivedChannels,
    colorMode: appearanceSnapshot.mode,
    colorModePreference: appearanceSnapshot.preference,
    locale: activeLocale,
    notify: slashNotify,
    t: slashTranslate,
    actions: {
      createChannel: createChannelDirect,
      togglePinsPanel: () => {
        if (showPinsPanel) {
          closePins();
        } else {
          setSelectedAgentProfileId(null);
          setTerminalSessionId(null);
          setShowSchedulesPanel(false);
          setShowPinsPanel(true);
        }
      },
      toggleSchedulesPanel: () => {
        if (showSchedulesPanel) {
          setShowSchedulesPanel(false);
        } else {
          setSelectedAgentProfileId(null);
          setTerminalSessionId(null);
          setShowPinsPanel(false);
          setShowSchedulesPanel(true);
        }
      },
      setChannelMuted: async (channel, muted) => {
        const full = findFullChannel(channel);
        if (!full) return;
        const ok = await handleToggleChannelMute(full, muted);
        if (ok) {
          notify(
            muted
              ? t('chat:slashCommands.mute.success', 'Muted conversation')
              : t('chat:slashCommands.unmute.success', 'Unmuted conversation'),
            'success',
          );
        } else {
          notify(
            t('chat:slashCommands.mute.failed', 'Could not update mute setting'),
            'error',
          );
        }
      },
      requestChannelLifecycle: (action, channel) => {
        const full = findFullChannel(channel);
        if (!full) return;
        setChannelLifecycleDialog({ action, channel: full });
      },
      unarchiveChannel: async (channel) => {
        const full = findFullChannel(channel);
        if (!full) return;
        const ok = await handleSetChannelArchived(full, false);
        if (ok) {
          notify(
            isUntitledChannel(full)
              ? t('chat:slashCommands.unarchiveChannel.successUntitled', 'Unarchived channel')
              : t('chat:slashCommands.unarchiveChannel.success', 'Unarchived #{name}', {
                  name: full.name,
                }),
            'success',
          );
        }
      },
      openChannelSettings: (channel) => {
        const full = findFullChannel(channel);
        if (full) openChannelSettings(full);
      },
      updateChannelTopic: (channel, topic) =>
        updateChannelSettingsDirect(
          channel,
          { topic },
          t('chat:slashCommands.topic.updated', 'Channel topic updated'),
          t('chat:slashCommands.topic.failed', 'Could not update channel topic'),
        ),
      renameChannel: (channel, name) =>
        updateChannelSettingsDirect(
          channel,
          { name },
          t('chat:slashCommands.renameChannel.updated', 'Channel renamed to #{name}', {
            name,
          }),
          t('chat:slashCommands.renameChannel.failed', 'Could not rename channel'),
        ),
      setChannelStarred: async (channel, starred) => {
        const full = findFullChannel(channel);
        if (!full) return;
        const ok = await handleSetChannelPlacement(full, { starred });
        if (ok) {
          notify(
            starred
              ? t('chat:slashCommands.star.success', 'Added to Starred')
              : t('chat:slashCommands.unstar.success', 'Removed from Starred'),
            'success',
          );
        } else {
          notify(
            t('chat:slashCommands.star.failed', 'Could not update starred state'),
            'error',
          );
        }
      },
      markChannelUnread: async (channel) => {
        const full = findFullChannel(channel);
        if (!full) return;
        const ok = await handleMarkChannelUnread(full);
        if (ok) {
          notify(t('chat:slashCommands.unread.success', 'Marked as unread'), 'success');
        } else {
          notify(
            t('chat:slashCommands.unread.failed', 'Could not mark conversation as unread'),
            'error',
          );
        }
      },
      copyChannelLink: async (channel) => {
        const full = findFullChannel(channel);
        if (!full) return;
        try {
          await handleCopyChannelLink(full);
          notify(t('chat:message.linkCopied', 'Link copied'), 'success');
        } catch {
          notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error');
        }
      },
      createSidebarGroup: createSidebarGroupDirect,
      openCreateSidebarGroupDialog: () => {
        setCreateGroupTarget('empty');
        setNewGroupName('');
      },
      toggleShowArchivedChannels: () => {
        setShowArchivedChannels((prev) => !prev);
      },
      openMembersDialog: () => {
        setShowMembersPanel(true);
      },
      openAddDmMembersDialog: (channelId) => {
        setAddingDmId(channelId);
      },
      addChannelMember: addChannelMemberDirect,
      openNewDmDialog: () => {
        setNewConversation('dm');
      },
      openDm: async (participant) => {
        const full = participantsRef.current.find((p) => p.id === participant.id);
        const target: Participant = full ?? {
          id: participant.id,
          name: participant.name,
          role: participant.role,
          status: participant.status === 'online' ? 'online' : 'offline',
          cliId: participant.cliId,
          description: participant.description,
          avatarUrl: participant.avatarUrl,
          archived: participant.archived,
        };
        const ok = await handleOpenDm(target);
        if (!ok) {
          notify(
            t('chat:slashCommands.dm.failed', 'Could not open direct message with {name}', {
              name: target.name,
            }),
            'error',
          );
        }
        return ok;
      },
      closeDm: async (channel) => {
        const full = findFullChannel(channel);
        if (!full) return;
        const ok = await handleCloseDm(full);
        if (ok) {
          notify(
            t('chat:slashCommands.closeDm.success', 'Direct message closed'),
            'success',
          );
        }
      },
      openNotesToSelf: async () => {
        if (selfDm) {
          openChannel(selfDm.id);
          return;
        }
        if (!currentUserId) return;
        const me = participantsRef.current.find(
          (p) => p.id === currentUserId && p.role === 'human',
        );
        const opened = await handleOpenDm(
          me ?? {
            id: currentUserId,
            name: auth.user?.name || notesToSelfLabel,
            role: 'human',
            status: 'online',
          },
        );
        if (!opened) {
          notify(
            t('chat:slashCommands.notes.failed', 'Could not open Notes to self'),
            'error',
          );
        }
      },
      openCommunityMembersDialog: () => {
        setShowCommunityMembers(true);
      },
      openGlobalSearch: (initialQuery) => {
        pageSearchRef.current?.openGlobal(initialQuery);
      },
      openChannelSearch: (channelId, initialQuery) => {
        pageSearchRef.current?.openChannel(channelId, initialQuery);
      },
      openPage: (nextPage) => {
        openPage(nextPage);
      },
      openChannel: (channelId) => {
        openChannel(channelId);
      },
      toggleSidebar: () => {
        if (isNarrow) {
          setMobileNavOpen((prev) => !prev);
        } else {
          setSidebarOpen((prev) => {
            const next = !prev;
            writeView(outboxScope, 'shell-sidebar-open', next);
            return next;
          });
        }
      },
      closeThread: () => {
        closeThread();
      },
      setColorMode: (mode) => {
        appearance.setMode(mode);
      },
      setLocale: (pref) => setLocalePreference(pref),
      openSettingsDialog: () => {
        setShowSettings(true);
      },
      openProfileDialog: () => {
        setShowProfileSettings(true);
      },
      openCreateWorkspaceDialog: () => {
        setShowCreateCommunity(true);
      },
      openNewLocalAgentWizard: () => {
        setDesktopAgentSetup('new-agent');
      },
    },
  };

  return (
    <TurnUsageProvider value={turnUsageState}>
    <SlashCommandProvider context={slashCommandContext}>
    <div className={workspaceStyles.shell} data-thread-visible={page === 'messages' && activeThreadRootId ? true : undefined}>
      <header className={workspaceStyles.titleBar} data-tauri-drag-region={isTauriDesktop() ? 'deep' : undefined}>
        <a
          href="#main-content"
          data-skip-link=""
          className={workspaceStyles.skipLink}
          onClick={() => {
            requestAnimationFrame(() => {
              document.getElementById('main-content')?.focus();
            });
          }}
        >
          {t('common:a11y.skipToMain', 'Skip to main content')}
        </a>
        {page !== 'agents' && page !== 'workshop' ? (
          <nav aria-label="Workspace controls" className={workspaceStyles.history}>
            <IconButton ref={navButton} data-highlight-expanded="false"
              aria-label={isNarrow ? (mobileNavOpen ? 'Hide navigation' : 'Show navigation') : (sidebarOpen ? 'Hide sidebar' : 'Show sidebar')}
              title={isNarrow ? (mobileNavOpen ? 'Hide navigation' : 'Show navigation') : (sidebarOpen ? 'Hide sidebar' : 'Show sidebar')}
              aria-expanded={navigationVisible} aria-controls="workspace-navigation" icon={<SidebarIcon size={16} />}
              onClick={() => {
                if (isNarrow) setMobileNavOpen(!mobileNavOpen);
                else {
                  setSidebarOpen(!sidebarOpen);
                  writeView(outboxScope, 'shell-sidebar-open', !sidebarOpen);
                }
              }} />
          </nav>
        ) : (
          <div className={workspaceStyles.history} aria-hidden="true" />
        )}
        <nav aria-label="Primary navigation" className={workspaceStyles.topNav}>
          <div role="tablist" aria-label="Apps" aria-orientation="horizontal" style={{ display: 'inline-flex', gap: 2 }}
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const dockOrder: WorkspacePage[] = workshopEnabled
                ? ['messages', 'agents', 'workshop']
                : ['messages', 'agents'];
              const currentIdx = Math.max(0, dockOrder.indexOf(page === 'activity' ? 'messages' : page));
              const next =
                event.key === 'Home'
                  ? dockOrder[0]
                  : event.key === 'End'
                    ? dockOrder[dockOrder.length - 1]
                    : dockOrder[(currentIdx + (event.key === 'ArrowRight' ? 1 : -1) + dockOrder.length) % dockOrder.length];
              openPage(next);
              event.currentTarget.querySelector<HTMLButtonElement>(`[data-app="${next}"]`)?.focus();
            }}>
            {(() => {
              const messagesLabel = t('chat:messages.title', 'Messages');
              const agentsLabel = t('agents:title', 'Agents');
              const workshopLabel = t('common:nav.workshop', 'Workshop');
              const workshopBetaLabel = `${workshopLabel} Beta`;
              return (
                <>
                  <button type="button" role="tab" data-app="messages" aria-label={messagesLabel} title={messagesLabel} aria-selected={page !== 'agents' && page !== 'workshop'} tabIndex={page !== 'agents' && page !== 'workshop' ? 0 : -1}
                    onClick={() => openPage('messages')}><ChatsCircleIcon size={15} aria-hidden="true" /><span>{messagesLabel}</span></button>
                  <button type="button" role="tab" data-app="agents" aria-label={agentsLabel} title={agentsLabel} aria-selected={page === 'agents'} tabIndex={page === 'agents' ? 0 : -1}
                    onPointerEnter={preloadAgents} onFocus={preloadAgents}
                    onClick={() => openPage('agents')}><RobotIcon size={15} aria-hidden="true" /><span>{agentsLabel}</span></button>
                  {workshopEnabled && (
                    <button type="button" role="tab" data-app="workshop" aria-label={workshopBetaLabel} title={workshopBetaLabel} aria-selected={page === 'workshop'} tabIndex={page === 'workshop' ? 0 : -1}
                      onPointerEnter={preloadWorkshop} onFocus={preloadWorkshop}
                      onClick={() => openPage('workshop')}><SparklesIcon size={15} aria-hidden="true" /><span>{workshopLabel}</span>{' '}<span className={workspaceStyles.topNavBeta}>Beta</span></button>
                  )}
                </>
              );
            })()}
          </div>
        </nav>
        <div className={workspaceStyles.titleBarActions}>
          <DesktopUpdate banner />
          <DeferredBuzzPageSearch
            searchRef={pageSearchRef}
            compact
            serverHttp={SERVER_HTTP}
            activeChannelId={activeChannelId}
            currentUserId={currentUserId}
            channels={channels}
            participants={participants}
            onOpenMessage={openMessage}
            onOpenChannel={openChannel}
            onOpenParticipant={(participant) => {
              if (participant.role === 'agent') openAgentProfile(participant.id);
              else void handleOpenDm(participant);
            }}
          />
          <button
            type="button"
            className={workspaceStyles.activityButton}
            data-activity-nav="true"
            data-selected={showActivityPanel ? 'true' : undefined}
            aria-label={
              unreadActivity.totalUnread > 0
                ? `${t('common:nav.activity', 'Activity')} ${unreadActivity.totalUnread > 99 ? '99+' : unreadActivity.totalUnread}`
                : t('common:nav.activity', 'Activity')
            }
            aria-describedby={unreadActivity.totalUnread > 0 ? 'activity-unread-summary' : undefined}
            aria-current={showActivityPanel ? 'page' : undefined}
            title={t('common:nav.activity', 'Activity')}
            onPointerEnter={preloadActivity}
            onFocus={preloadActivity}
            onClick={() => openPage('activity')}
          >
            <BellIcon size={16} aria-hidden="true" />
            <span className="sr-only">{t('common:nav.activity', 'Activity')}</span>
            {unreadActivity.totalUnread > 0 ? (
              <CountBadge
                count={unreadActivity.totalUnread}
                label={t('common:a11y.unreadActivityCount', '{count} unread items', {
                  count: unreadActivity.totalUnread,
                })}
              />
            ) : null}
          </button>
          {unreadActivity.totalUnread > 0 ? (
            <span id="activity-unread-summary" className="sr-only">
              {t('common:a11y.unreadActivityCount', '{count} unread items', {
                count: unreadActivity.totalUnread,
              })}
            </span>
          ) : null}
          <ProfileButton user={auth.user}
            fallbackName={participants.find(p => p.id === currentUserId)?.name || 'Owner'}
            fallbackAvatarUrl={participants.find(p => p.id === currentUserId)?.avatarUrl}
            organizations={auth.organizations} activeOrg={auth.activeOrg}
            colorMode={appearanceSnapshot.preference} onColorModeChange={mode => appearance.setMode(mode)}
            onSwitchOrg={orgId => void auth.switchOrganization(orgId)}
            onOpenCreateOrg={() => setShowCreateCommunity(true)} onOpenCommunityMembers={() => setShowCommunityMembers(true)}
            onOpenProfileSettings={() => setShowProfileSettings(true)} onOpenSettings={() => setShowSettings(true)}
            settingsTrigger={settingsButton} onSignOut={() => { clearWorkshopSnapshotCache(); void auth.signOut(); }} />
        </div>
      </header>
      <div className={workspaceStyles.workspace}>
        <Panel as="div" joined>
          <div className={workspaceStyles.columns} data-mobile-nav-open={drawerOpen}>
            <aside
              className={workspaceStyles.navigation}
              id="workspace-navigation"
              hidden={!navigationVisible}
              data-keep-alive-hidden={!showSidebar ? 'true' : undefined}
              aria-hidden={!showSidebar ? true : undefined}
              inert={!showSidebar}
              role={drawerOpen && showSidebar ? 'dialog' : undefined}
              aria-modal={drawerOpen && showSidebar ? true : undefined}
              aria-label={t('common:a11y.workspaceNavigation', 'Workspace navigation')}
            >
                <ResizableSidebar scope={outboxScope}>
                  <SidebarFrame as="div" label={t('common:a11y.workspaceNavigation', 'Workspace navigation')}>
                {reconnecting && <div role="status" className={workspaceStyles.connection}>Reconnecting…</div>}
                {visibleConversationSections.map(({ key, title }) => {
                  const group = key.startsWith('group:') ? sidebarGroups.find(g => 'group:' + g.id === key) : undefined;
                  const add = key === 'dms' ? { label: 'New message', run: () => setNewConversation('dm') }
                    : { label: group
                          ? t('chat:channel.newChannelInSection', 'New channel in {section}', { section: title })
                          : key === 'starred'
                            ? t('chat:channel.newChannelInStarred', 'New channel in Starred')
                            : t('chat:channel.newChannel', 'New channel'),
                        disabled: creatingChannelPending,
                        run: () => void createChannelInstant({ targetSection: group?.id ?? key }) };
                  return <ConversationSection key={key} id={key} title={title} view={sectionView} add={add}
                    actions={group ? <>
                      <MenuItem onClick={() => { setRenameGroupTarget(group); setRenameGroupName(group.name); }}>
                        <MenuIcon><PencilSimpleIcon size={14} /></MenuIcon>Rename section
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem tone="danger" onClick={() => void handleDeleteSidebarGroup(group.id)}>
                        <MenuIcon><TrashIcon size={14} /></MenuIcon>Delete section
                      </MenuItem>
                    </> : key === 'channels' ? <MenuItem onClick={() => { setCreateGroupTarget('empty'); setNewGroupName(''); }}>
                      <MenuIcon><FolderSimpleIcon size={14} /></MenuIcon>New section
                    </MenuItem> : undefined}>
                    {sectionRows.get(key)?.map(ch => sidebarChannelRow(ch, title))}
                    {key === 'dms' && !selfDm && !sectionView.unreads.includes(key) && currentUserId &&
                      <NavigationItem label={notesToSelfLabel} icon={<ChatCircleIcon size={16} />} onClick={() => {
                        const me = participants.find(p => p.id === currentUserId && p.role === 'human');
                        void handleOpenDm(me ?? { id: currentUserId, name: auth.user?.name || notesToSelfLabel, role: 'human', status: 'online' })
                          .then(opened => { if (!opened) setNavigationError('Could not open Notes to self'); })
                          .catch(() => setNavigationError('Could not open Notes to self'));
                      }} />}
                    {key === 'channels' && archivedChannels.length > 0 && <div>
                      <Button variant="quiet" size="xs" aria-expanded={showArchivedChannels} onClick={() => setShowArchivedChannels(v => !v)}>
                        {showArchivedChannels
                          ? t('chat:channel.hideArchived', 'Hide archived channels ({count})', {
                              count: archivedChannels.length,
                            })
                          : t('chat:channel.archivedCount', 'Archived channels ({count})', {
                              count: archivedChannels.length,
                            })}
                      </Button>
                      {showArchivedChannels && archivedChannels.map(ch => sidebarChannelRow(ch, 'Archived'))}
                    </div>}
                  </ConversationSection>;
                })}
              </SidebarFrame>
            </ResizableSidebar>
            </aside>
            {drawerOpen && showSidebar && <button type="button" aria-label="Dismiss navigation" className={workspaceStyles.scrim}
              onClick={() => { setMobileNavOpen(false); navButton.current?.focus(); }} />}
            <div className={workspaceStyles.conversationLayout} inert={drawerOpen && showSidebar}>
              <main
                id={messagesActive ? 'main-content' : undefined}
                tabIndex={messagesActive ? -1 : undefined}
                aria-hidden={messagesActive ? undefined : true}
                inert={!messagesActive}
                data-messages-keep-alive={messagesActive ? 'active' : 'hidden'}
                className={
                  messagesActive
                    ? workspaceStyles.conversation
                    : `${workspaceStyles.conversation} ${workspaceStyles.keepAliveLayer}`
                }
                data-buzz-surface=""
                data-overlay-boundary=""
              >
                <h1 className="sr-only">
                  {activeChannel
                    ? getChannelDisplayTitle(activeChannel, t)
                    : t('common:a11y.selectChannel', 'Select a channel')}
                </h1>
                <PanelHeader
                  title={activeChannel ? (
                    <ChannelHeaderIdentity
                      ref={membersButton}
                      channelId={activeChannel.id}
                      name={getChannelDisplayTitle(activeChannel, t)}
                      autoTitleStatus={
                        activeChannel.kind === 'dm'
                          ? 'manual'
                          : (activeChannel.autoTitleStatus ?? 'manual')
                      }
                      topic={activeChannel.kind !== 'dm' ? activeChannel.topic : undefined}
                      members={channelMembersList}
                      participants={participants}
                      open={showMembersPanel}
                      canManage={activeChannel.kind !== 'dm'}
                      onOpen={() => setShowMembersPanel(true)}
                    />
                  ) : t('chat:channel.selectChannel', 'Select a channel')}
                  actions={activeChannel && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      {unreadThreadsInChannel.length > 0 && (
                        <MenuRoot>
                          <MenuTrigger
                            render={
                              <Button
                                variant="quiet"
                                size="xs"
                                data-unread-threads-trigger="true"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 6,
                                  color: 'var(--text-danger)',
                                  fontWeight: 600,
                                }}
                              >
                                <span
                                  aria-hidden="true"
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: '50%',
                                    background: 'var(--surface-status-danger)',
                                  }}
                                />
                                {unreadThreadsInChannel.length}{' '}
                                {unreadThreadsInChannel.length === 1 ? 'unread thread' : 'unread threads'}
                              </Button>
                            }
                          />
                          <MenuPopup align="end" size="compact">
                            {unreadThreadsInChannel.map((root) => (
                              <MenuItem
                                key={root.id}
                                data-unread-thread-jump={root.id}
                                onClick={() => {
                                  setThreadRoot(root);
                                  openMessage(root, true);
                                }}
                              >
                                <span
                                  style={{
                                    maxWidth: 220,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {root.content.trim().slice(0, 48) || '[Attachment]'}
                                </span>
                                <span
                                  style={{
                                    marginLeft: 8,
                                    fontSize: 11,
                                    fontWeight: 600,
                                    color: 'var(--text-danger)',
                                  }}
                                >
                                  {root.unreadReplyCount} new
                                </span>
                              </MenuItem>
                            ))}
                          </MenuPopup>
                        </MenuRoot>
                      )}
                      <ChannelRunningSchedulesButton
                        runningCount={activeChannelRunningSchedules.length}
                        summaryTitle={activeChannelRunningSchedules
                          .map((s) => {
                            const name = s.title?.trim() || s.prompt.slice(0, 48);
                            const step = getActiveNarrativeText(
                              scheduleProgressById[s.id] ?? s.runningProgress ?? undefined,
                            );
                            return step ? `${name} — ${step}` : name;
                          })
                          .join('\n')}
                        open={showSchedulesPanel}
                        onToggle={() => {
                          if (showSchedulesPanel) setShowSchedulesPanel(false);
                          else {
                            setSelectedAgentProfileId(null);
                            setTerminalSessionId(null);
                            setShowPinsPanel(false);
                            setShowSchedulesPanel(true);
                          }
                        }}
                      />
                      <ChannelPinsButton
                        ref={pinsButton}
                        open={showPinsPanel}
                        onToggle={() => {
                          if (showPinsPanel) closePins();
                          else {

                            setSelectedAgentProfileId(null);
                            setTerminalSessionId(null);
                            setShowSchedulesPanel(false);
                            setShowPinsPanel(true);
                          }
                        }}
                      />
                      <MenuRoot>
                        <MenuTrigger
                          render={
                            <IconButton
                              ref={channelMenuButton}
                              hint="familiar"
                              size="toolbar"
                              aria-label="Channel menu"
                              title="Channel actions"
                              icon={<DotsThreeIcon size={16} aria-hidden="true" />}
                            />
                          }
                        />
                        <MenuPopup align="end" size="compact">
                          <MenuItem
                            onClick={() => {
                              if (showSchedulesPanel) setShowSchedulesPanel(false);
                              else {
                                setSelectedAgentProfileId(null);
                                setTerminalSessionId(null);
                                setShowPinsPanel(false);
                                setShowSchedulesPanel(true);
                              }
                            }}
                          >
                            <MenuIcon>
                              <ClockIcon size={14} />
                            </MenuIcon>
                            <span style={{ flex: 1 }}>{t('agents:schedule.title', 'Schedules')}</span>
                            {activeChannelSchedulesCount > 0 && (
                              <span
                                style={{
                                  marginLeft: 12,
                                  fontSize: 11,
                                  fontWeight: 500,
                                  color: 'var(--text-muted, #6b7280)',
                                  fontVariantNumeric: 'tabular-nums',
                                }}
                              >
                                {activeChannelSchedulesCount}
                              </span>
                            )}
                          </MenuItem>
                          {activeChannel.kind !== 'dm' &&
                            (!activeChannel.createdByUserId ||
                              activeChannel.createdByUserId === currentUserId) && (
                              <MenuItem onClick={() => openChannelSettings(activeChannel, channelMenuButton.current)}>
                                <MenuIcon>
                                  <GearIcon size={14} />
                                </MenuIcon>
                                Channel settings…
                              </MenuItem>
                            )}
                          {activeChannel.kind === 'dm' && <MenuItem onClick={() => setAddingDmId(activeChannel.id)}>
                            Add people and agents…
                          </MenuItem>}
                          <MenuItem
                            onClick={() =>
                              void handleToggleChannelMute(activeChannel, !activeChannel.muted)
                            }
                          >
                            <MenuIcon>
                              {activeChannel.muted ? <BellIcon size={14} /> : <BellSlashIcon size={14} />}
                            </MenuIcon>
                            {activeChannel.muted ? 'Unmute' : 'Mute'}
                          </MenuItem>
                          <MenuItem
                            data-action="copy-header-channel-link"
                            onClick={() => {
                              void handleCopyChannelLink(activeChannel)
                                .then(() => notify(t('chat:message.linkCopied', 'Link copied'), 'success'))
                                .catch(() => notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error'));
                            }}
                          >
                            <MenuIcon>
                              <LinkIcon size={14} />
                            </MenuIcon>
                            {t('chat:message.copyLink', 'Copy link')}
                          </MenuItem>
                          <MenuSeparator />
                          {activeChannel.kind === 'dm' ? (
                            <MenuItem onClick={() => void handleCloseDm(activeChannel)}>
                              <MenuIcon>
                                <XIcon size={14} />
                              </MenuIcon>
                              Close conversation
                            </MenuItem>
                          ) : activeChannel.archived ? (
                            (!activeChannel.createdByUserId ||
                              activeChannel.createdByUserId === currentUserId) && (
                              <MenuItem
                                onClick={() => void handleSetChannelArchived(activeChannel, false)}
                              >
                                <MenuIcon>
                                  <ArchiveOffIcon size={14} />
                                </MenuIcon>
                                Unarchive channel
                              </MenuItem>
                            )
                          ) : !activeChannel.createdByUserId ||
                            activeChannel.createdByUserId === currentUserId ? (
                            <>
                              <MenuItem
                                onClick={() =>
                                  setChannelLifecycleDialog({
                                    action: 'archive',
                                    channel: activeChannel,
                                  })
                                }
                              >
                                <MenuIcon>
                                  <ArchiveIcon size={14} />
                                </MenuIcon>
                                Archive channel
                              </MenuItem>
                              <MenuItem
                                tone="danger"
                                onClick={() =>
                                  setChannelLifecycleDialog({
                                    action: 'delete',
                                    channel: activeChannel,
                                  })
                                }
                              >
                                <MenuIcon>
                                  <TrashIcon size={14} />
                                </MenuIcon>
                                Delete channel
                              </MenuItem>
                            </>
                          ) : (
                            <MenuItem
                              tone="danger"
                              onClick={() =>
                                setChannelLifecycleDialog({
                                  action: 'leave',
                                  channel: activeChannel,
                                })
                              }
                            >
                              <MenuIcon>
                                <SignOutIcon size={14} />
                              </MenuIcon>
                              Leave channel
                            </MenuItem>
                          )}
                        </MenuPopup>
                      </MenuRoot>
                    </div>
                  )}
                />
                {workspaceError && (
                  <div className={workspaceStyles.navigationError} role="status">
                    <span>{workspaceError}</span>
                    <Button variant="outline" size="sm" onClick={() => setStartupAttempt(n => n + 1)}>Retry</Button>
                  </div>
                )}
                {quotaErrorBanner && (
                  <div style={{ padding: '8px 20px 0' }}>
                    <QuotaErrorBanner
                      message={quotaErrorBanner.message}
                      resource={quotaErrorBanner.resource}
                      onDismiss={() => setQuotaErrorBanner(null)}
                    />
                  </div>
                )}
                {navigationError && (
                  <div className={workspaceStyles.navigationError} role="alert">
                    <span>{navigationError}</span>
                    <IconButton
                      size="toolbar"
                      aria-label="Dismiss error"
                      title="Dismiss error"
                      icon={<XIcon size={16} aria-hidden="true" />}
                      onClick={() => setNavigationError(null)}
                    />
                  </div>
                )}

                {/* Real Botmux Pending Asks */}
                {channelAsks.length > 0 && (
                  <div
                    style={{
                      padding: '10px 24px',
                      maxHeight: '40%',
                      overflowY: 'auto',
                      borderBottom: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    {channelAsks.map(renderAsk)}
                  </div>
                )}

                {/* Buzz Channel Timeline + Composer + Inline Thread Sheet */}
                <ComposerScopeProvider>
                  <ConversationSurface
                    activeChannel={activeChannel}
                    messages={displayMessages}
                    historyView={{
                      readingState: channelHistory.readingState,
                      historyStatus: timeline.status,
                      firstUnreadMessageId: unreadDivider?.channelId === activeChannelId ? unreadDivider.firstUnreadMessageId : null,
                      hasHistoryPage: timeline.hasPage,
                      gapBeforeId: timeline.gapBeforeId,
                      readTrackingEnabled: messagesActive && !drawerOpen && sidebarReady && !timeline.restored && !jumpTarget && !resolvingLink,
                      onRetryHistory: () => void channelHistory.refresh(readPageFor(activeChannelId)),
                      onVisibleMessages: handleVisibleMessages,
                    }}
                    participants={participants}
                    channelMembers={channelMembersList}
                    channelMembersState={
                      !activeChannelId
                        ? 'loading'
                        : membersLoadedChannelId === activeChannelId
                          ? 'ready'
                          : membersError
                            ? 'error'
                            : 'loading'
                    }
                    currentUserId={currentUserId}
                    hasMore={hasMore}
                    loadingMore={loadingMore}
                    onLoadOlder={() => void handleLoadOlder()}
                    activeThreadRootId={activeThreadRootId}
                    threadRoot={threadRoot}
                    threadReplies={displayThreadReplies}
                    threadQuotedMessages={threadQuotedMessages}
                    resolvingReplyIds={resolvingReplyIds}
                    threadLoading={threadLoading}
                    threadError={threadError}
                    onRetryLoadThread={() => setThreadRetryNonce((n) => n + 1)}
                    timelineFocus={messageFocus?.channelId === activeChannelId ? messageFocus.timeline : undefined}
                    replyFocus={messageFocus?.channelId === activeChannelId ? messageFocus.reply : undefined}
                    unreadSince={unreadDivider?.channelId === activeChannelId ? unreadDivider.since : null}
                    typingLabels={activeTypingLabels}
                    editingMessageId={editingMessageId}
                    editingDraft={editingDraft}
                    onEditingDraftChange={setEditingDraft}
                    onStartEdit={(msg) => {
                      setEditingMessageId(msg.id);
                      setEditingDraft(msg.content);
                    }}
                    onSaveEdit={(id) => void handleSaveEdit(id)}
                    onCancelEdit={() => setEditingMessageId(null)}
                    onDelete={requestDeleteMessage}
                    onTogglePin={(msg) => void handleTogglePin(msg).catch((error: Error) => {
                      if (channelRef.current === msg.channelId) setNavigationError(error.message);
                    })}
                    onToggleReaction={(id, emoji) => void handleToggleReaction(id, emoji)}
                    onOpenThread={(id, write) => {
                      jumpSequence.current++;
                      setJumpTarget(null);
                      const cached = messages.find((m) => m.id === id) ?? null;
                      if (cached) setThreadRoot(cached);
                      if (!write && cached?.unreadReplyCount && cached.firstUnreadReplyId) {
                        const sequence = performance.now();
                        setMessageFocus({ channelId: activeChannelId, timeline: { id, sequence }, reply: { id: cached.firstUnreadReplyId, sequence } });
                      } else setMessageFocus((current) => (current?.reply ? { ...current, reply: undefined } : current));
                      setActiveThreadRootId(id);
                    }}
                    onOpenReply={openMessage}
                    onCloseThread={closeThread}
                    onOpenTerminal={openTerminalSession}
                    onOpenMedia={(attachments, selectedId) =>
                      setMediaViewer({ attachments, selectedId })
                    }
                    onOpenAgentProfile={openAgentProfile}
                    onUploadFile={handleUploadFile}
                    onSendMessage={handleSendMessage}
                    onRetryDelivery={retryMessageDelivery}
                    onRetryAgentTurn={handleRetryAgentTurn}
                    onContinueMentionRelay={handleContinueMentionRelay}
                    onFetchRawThread={handleFetchRawThread}
                    approvalActions={(reply) => asksForReply(reply).map(renderAsk)}
                    onSendThreadReply={handleSendThreadReply}
                    onTyping={handleTyping}
                    onUnarchiveChannel={(channel) => void handleSetChannelArchived(channel, false)}
                    onOpenChannelSettings={openChannelSettings}
                    composerFocusTarget={composerFocusTarget}
                  />
                </ComposerScopeProvider>
              </main>

              <Suspense fallback={null}>
                {page === 'agents' ? (
                  <div className={workspaceStyles.activePageLayer} data-active-page-layer="agents">
                    <AgentsPage
                      agents={activeAgents}
                      archived={archivedAgents}
                      selected={selectedAgentProfileId}
                      onSelect={handleSelectAgentFromPage}
                      onOpenDm={(agent) => void handleOpenDm(agent)}
                      onOpenWorkshop={workshopEnabled ? () => openPage('workshop') : undefined}
                      onCreateLocalAgent={isTauriDesktop() ? () => setDesktopAgentSetup('new-agent') : undefined}
                      serverUrl={SERVER_HTTP}
                      communityId={auth.activeOrganizationId ?? undefined}
                    />
                  </div>
                ) : page === 'workshop' && workshopEnabled ? (
                  <div className={workspaceStyles.activePageLayer} data-active-page-layer="workshop">
                    <WorkshopPage
                      serverHttp={SERVER_HTTP}
                      communityId={auth.activeOrganizationId ?? null}
                      agents={activeAgents}
                      participants={participants}
                      currentUserId={currentUserId}
                      workingChannelIds={workingChannelIds}
                      initialInstallationId={workshopRouteTarget.installationId}
                      initialPluginId={workshopRouteTarget.pluginId}
                      initialBotId={workshopRouteTarget.botId ?? null}
                      onTryAgent={(agent, draftPrompt) => void handleOpenDm(agent, draftPrompt)}
                      onOpenMedia={(attachments, selectedId) =>
                        setMediaViewer({ attachments, selectedId })
                      }
                      onOpenTerminal={openTerminalSession}
                      onOpenAgentProfile={openAgentProfile}
                    />
                  </div>
                ) : showActivityPanel ? (
                  <main
                    id="main-content"
                    tabIndex={-1}
                    className={`${workspaceStyles.conversation} ${workspaceStyles.activePageLayer}`}
                    data-active-page-layer="activity"
                  >
                    <ActivityPanel
                      items={activityFeed.items.map((item) => {
                        const matched = channels.find((c) => c.id === item.channelId);
                        if (!matched) return item;
                        const resolved = displayChannel(matched);
                        return {
                          ...item,
                          channelName: getChannelDisplayName(resolved, t),
                          channelUntitled: isUntitledChannel(resolved),
                        };
                      })}
                      totalUnread={unreadActivity.totalUnread} loading={activityFeed.loading} failed={activityFeed.failed}
                      onRefresh={() => { unreadActivity.refresh(); recentActivity.refresh(); }}
                      unreadOnly={activityUnreadOnly} onUnreadChange={setActivityUnreadOnly} onOpenMessage={openMessage} />
                  </main>
                ) : null}
              </Suspense>

              {detailPane && (
                <div
                  className={workspaceStyles.details}
                  data-pane={detailPane}
                  data-expanded={detailPane === 'terminal' && terminalExpanded ? 'true' : undefined}
                  style={
                    detailPane === 'agent'
                      ? ({ '--details-width': `${agentPanelWidth}px` } as React.CSSProperties)
                      : undefined
                  }
                >
                  {detailPane === 'agent' && (
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="Resize agent details panel"
                      aria-valuenow={agentPanelWidth}
                      aria-valuemin={320}
                      aria-valuemax={680}
                      tabIndex={0}
                      data-panel-resize=""
                      data-dragging={agentPanelResizing ? '' : undefined}
                      className={workspaceStyles.detailsResizeHandle}
                      onPointerDown={startAgentPanelResize}
                      onDoubleClick={() => {
                        setAgentPanelWidth(448);
                        try {
                          localStorage.setItem('bubai:agent-panel-width', '448');
                        } catch {
                          // Ignore
                        }
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                          event.preventDefault();
                          const delta = event.key === 'ArrowLeft' ? 24 : -24;
                          const next = Math.max(320, Math.min(680, agentPanelWidth + delta));
                          setAgentPanelWidth(next);
                          try {
                            localStorage.setItem('bubai:agent-panel-width', String(next));
                          } catch {
                            // Ignore
                          }
                        }
                      }}
                    />
                  )}
                  {showSchedulesPanel && activeChannel && (
                    <Suspense fallback={null}>
                      <ChannelSchedulesPanel
                        key={`schedules-${activeChannelId}`}
                        channelId={activeChannel.id}
                        channelName={getChannelDisplayName(activeChannel, t)}
                        channelHasHashPrefix={
                          activeChannel.kind !== 'dm' && !isUntitledChannel(activeChannel)
                        }
                        bots={participants
                          .filter((p) => p.role === 'agent' && !p.archived)
                          .map((p) => ({ id: p.id, name: p.name }))}
                        apiBaseUrl={SERVER_HTTP}
                        apiFetch={apiFetch}
                        refreshSignal={scheduleRevision}
                        scheduleProgressById={scheduleProgressById}
                        onActiveCountChange={setActiveChannelSchedulesCount}
                        onRunningSchedulesChange={setActiveChannelRunningSchedules}
                        onOpenMessage={openMessageById}
                        onClose={() => setShowSchedulesPanel(false)}
                      />
                    </Suspense>
                  )}
                  {showPinsPanel && activeChannel && (
                    <ChannelPinsPanel
                      key={activeChannelId}
                      pins={pins}
                      participants={participants}
                      channelKind={activeChannel.kind}
                      loading={pinsLoading}
                      error={pinsError}
                      onRetry={() => setPinsRevision((revision) => revision + 1)}
                      onClose={closePins}
                      onOpenMessage={openMessage}
                      onUnpin={(message) => handleTogglePin({ ...message, pinned: true })}
                    />
                  )}

                  {/* Buzz-style Agent Profile Detail Panel */}
                  {selectedAgentProfileId && (
                    <Suspense fallback={null}>
                      <AgentProfilePanel
                        key={selectedAgentProfileId}
                        agentId={selectedAgentProfileId}
                        activeChannelId={activeChannelId}
                        currentUserId={currentUserId}
                        serverHttp={SERVER_HTTP}
                        allChannels={channels}
                        scheduleRefreshSignal={scheduleRevision}
                        scheduleProgressById={scheduleProgressById}
                        presenceRefreshSignal={presenceRevision}
                        onClose={() => closeAgentProfile(true)}
                        onOpenDm={(agentId) => {
                          const target = agents.find((a) => a.id === agentId);
                          if (target) void handleOpenDm(target);
                        }}
                        onOpenChannel={openChannel}
                        onOpenMessage={openMessageById}
                        onOpenWorkshop={workshopEnabled ? openWorkshopTarget : undefined}
                        onOpenTerminal={openTerminalSession}
                        onUploadFile={handleUploadFile}
                        onDirtyChange={setAgentPanelDirty}
                        onAgentUpdated={(updated) => {
                          setParticipants((prev) =>
                            prev.map((p) =>
                              p.id === updated.id
                                ? {
                                    ...p,
                                    name: updated.name,
                                    description: updated.description,
                                    avatarUrl: updated.avatarUrl || undefined,
                                    archived: updated.archived,
                                    status: updated.status,
                                  }
                                : p,
                            ),
                          );
                        }}
                        onChannelMembersChanged={(channelId) => {
                          if (channelRef.current === channelId) {
                            setMembersRevision((revision) => revision + 1);
                          }
                        }}
                      />
                    </Suspense>
                  )}

                  {pendingAgentLeave && (
                    <AlertDialog
                      title="Discard unsaved changes?"
                      description="Your unsaved edits to this agent will be lost."
                      onClose={() => setPendingAgentLeave(null)}
                      actions={
                        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                          <Button
                            variant="subtle"
                            size="sm"
                            onClick={() => setPendingAgentLeave(null)}
                          >
                            Keep editing
                          </Button>
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => {
                              const next = pendingAgentLeave.proceed;
                              setPendingAgentLeave(null);
                              setAgentPanelDirty(false);
                              next();
                            }}
                          >
                            Discard changes
                          </Button>
                        </div>
                      }
                    />
                  )}

                  {/* Buzz-style Framed Botmux Terminal Pane */}
                  {terminalSessionId && (() => {
                    const activeTermSession = sessions.find(
                      (s) => s.sessionId === terminalSessionId,
                    );
                    const termAgentId =
                      activeTermSession?.larkAppId || terminalReturnAgentId || undefined;
                    const termAgent = termAgentId
                      ? agents.find((a) => a.id === termAgentId)
                      : undefined;
                    const siblingSessions = (
                      termAgentId
                        ? sessions.filter((s) => s.larkAppId === termAgentId)
                        : activeTermSession
                          ? [activeTermSession]
                          : []
                    ).map((s) => ({
                      sessionId: s.sessionId,
                      label: s.title || s.sessionId.slice(0, 8),
                      state: s.state || s.status || 'active',
                      workingDir: s.workingDir,
                    }));

                    return (
                      <Suspense fallback={null}>
                        <TerminalPane
                          sessionId={terminalSessionId}
                          agent={termAgent}
                          sessionLabel={activeTermSession?.title}
                          sessionState={
                            activeTermSession?.state || activeTermSession?.status || 'active'
                          }
                          workingDir={activeTermSession?.workingDir}
                          siblingSessions={siblingSessions}
                          terminalUrl={activeTerminalLink?.url ?? null}
                          terminalLinkLoaded={Boolean(activeTerminalLink)}
                          historyContent={activeSessionHistory?.content ?? null}
                          showingHistory={Boolean(activeSessionHistory)}
                          actionBusy={sessionActionBusy}
                          expanded={terminalExpanded}
                          canReturnToProfile={Boolean(terminalReturnAgentId)}
                          onReturnToProfile={
                            terminalReturnAgentId
                              ? () => openAgentProfile(terminalReturnAgentId)
                              : undefined
                          }
                          onOpenAgentProfile={openAgentProfile}
                          onSelectSession={(nextSid) =>
                            openTerminalSession(nextSid, {
                              agentId: terminalReturnAgentId || termAgentId,
                            })
                          }
                          onSessionAction={(op) => void handleSessionAction(op)}
                          onToggleHistory={() => void handleLoadSessionHistory()}
                          onToggleExpand={() => setTerminalExpanded((v) => !v)}
                          onClose={() => {
                            setTerminalSessionId(null);
                            setTerminalReturnAgentId(null);
                          }}
                        />
                      </Suspense>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>
        </Panel>
      </div>

      {settingsMounted && (
        <Suspense fallback={null}>
          <NotificationSettingsDialog
            open={showSettings}
            onOpenChange={setShowSettings}
            triggerRef={settingsButton}
            enabled={desktopNotifications}
            onEnabledChange={changeDesktopNotifications}
            activeOrgId={auth.activeOrg?.id ?? null}
            channels={channels.filter(channel => channel.kind === 'channel' && !channel.archived)}
            localAgentsAvailable={Boolean(auth.user?.id)}
            onReplayOnboarding={auth.user?.id ? () => {
              setShowSettings(false);
              setDesktopAgentSetup('onboarding');
            } : undefined}
          />
        </Suspense>
      )}
      {desktopAgentSetup && auth.user?.id && (
        <Suspense fallback={null}>
          <DesktopOnboardingWizard
            key={desktopAgentSetup}
            mode={desktopAgentSetup}
            userId={auth.user.id}
            channels={channels.filter(channel => channel.kind === 'channel' && !channel.archived)}
            onClose={agentAdded => {
              if (desktopAgentSetup === 'onboarding' || agentAdded) {
                markDesktopOnboardingDone(SERVER_HTTP, auth.user!.id);
              }
              setDesktopAgentSetup(null);
              if (agentAdded) openPage('agents');
            }}
          />
        </Suspense>
      )}
      {desktopAgentSetup === 'new-agent' && !auth.user?.id && (
        <Dialog
          open
          onOpenChange={open => { if (!open) setDesktopAgentSetup(null); }}
          title={t('desktop:localAgent.signInTitle', 'Sign in to create a local agent')}
          description={t(
            'desktop:localAgent.signInDescription',
            'Local agents must be linked to a BubAI account. Sign in on a server with login enabled first.',
          )}
          actions={<Button variant="primary" onClick={() => {
            setDesktopAgentSetup(null);
            setShowSettings(true);
          }}>{t('desktop:localAgent.openSettings', 'Open settings')}</Button>}
        />
      )}
      {activeChannel?.kind === 'dm' && addingDmId === activeChannel.id && (
        <Suspense fallback={null}>
          <DmMembersDialog key={activeChannel.id}
            participants={participants} dmKey={activeChannel.dmKey ?? ''} close={() => setAddingDmId('')}
            submit={async (participantKeys, history) => {
              const response = await apiFetch(`${SERVER_HTTP}/api/channels/${encodeURIComponent(activeChannel.id)}/dm-members`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ participantKeys, history }),
              });
              const result = await response.json() as { historyChoiceRequired?: boolean; channel?: Channel; error?: string };
              if (!response.ok) throw new Error(result.error || 'Could not add members');
              if (result.historyChoiceRequired) return true;
              const channel = result.channel;
              if (!channel) throw new Error('Could not open direct conversation');
              setChannels(current => current.some(c => c.id === channel.id)
                ? current.map(c => c.id === channel.id ? { ...c, ...channel } : c) : [...current, channel]);
              openChannel(channel.id);
              return false;
            }} />
        </Suspense>
      )}
      {activeChannel && (
        <ChannelMembersDialog
          key={activeChannelId}
          open={showMembersPanel}
          channelName={getChannelDisplayTitle(activeChannel, t)}
          currentUserId={currentUserId}
          ownerId={channelOwnerId}
          canManage={activeChannel.kind !== 'dm'}
          triggerRef={membersButton}
          members={channelMembersList}
          participants={participants}
          loading={membersLoading}
          error={membersError}
          onRetry={() => setMembersRevision((revision) => revision + 1)}
          onOpenChange={setShowMembersPanel}
          onAdd={(participant) => changeChannelMember('POST', participant.role === 'agent'
            ? { agentId: participant.id } : { userId: participant.id })}
          onRemove={(member) => changeChannelMember('DELETE', member.agentId
            ? { agentId: member.agentId } : { userId: member.userId || undefined })}
          onToggleAutoReply={(agentId, autoReply) => changeChannelMember('POST', { agentId, autoReply })}
          onOpenAgentProfile={openAgentProfile}
        />
      )}

      {/* Non-member Agent @-mention Invite Confirmation Dialog (Buzz/Slack UX) */}
      {mentionInviteDialog && (
        <AlertDialog
          title={
            mentionInviteDialog.isUntitled
              ? t('chat:channel.inviteMentionUntitledTitle', 'Invite {agents} to this channel?', {
                  agents: mentionInviteDialog.agents.map((a) => a.name).join(', '),
                })
              : t('chat:channel.inviteMentionTitle', 'Invite {agents} to #{channel}?', {
                  agents: mentionInviteDialog.agents.map((a) => a.name).join(', '),
                  channel: mentionInviteDialog.channelName,
                })
          }
          description={
            mentionInviteDialog.isUntitled
              ? t(
                  'chat:channel.inviteMentionUntitledDescription',
                  '{agents} is not currently in this channel, so sending directly will not trigger a reply. You can invite them first and send, or send as a plain mention.',
                  {
                    agents: mentionInviteDialog.agents.map((a) => a.name).join(', '),
                  },
                )
              : t(
                  'chat:channel.inviteMentionDescription',
                  '{agents} is not currently in #{channel}, so sending directly will not trigger a reply. You can invite them first and send, or send as a plain mention.',
                  {
                    agents: mentionInviteDialog.agents.map((a) => a.name).join(', '),
                    channel: mentionInviteDialog.channelName,
                  },
                )
          }
          pending={mentionInvitePending}
          initialFocus={mentionInvitePrimaryButtonRef}
          onClose={() => {
            if (mentionInvitePending) return;
            const current = mentionInviteDialog;
            setMentionInviteDialog(null);
            setMentionInviteError(null);
            current.resolve('cancel');
          }}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <Button
                variant="quiet"
                size="sm"
                disabled={mentionInvitePending}
                onClick={() => {
                  const current = mentionInviteDialog;
                  setMentionInviteDialog(null);
                  setMentionInviteError(null);
                  current.resolve('cancel');
                }}
              >
                {t('common:actions.cancel', 'Cancel')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={mentionInvitePending}
                onClick={() => {
                  const current = mentionInviteDialog;
                  setMentionInviteDialog(null);
                  setMentionInviteError(null);
                  current.resolve('send-only');
                }}
              >
                {t('chat:channel.sendOnly', 'Send only')}
              </Button>
              <Button
                ref={mentionInvitePrimaryButtonRef}
                variant="primary"
                size="sm"
                loading={mentionInvitePending}
                onClick={async () => {
                  const current = mentionInviteDialog;
                  setMentionInvitePending(true);
                  setMentionInviteError(null);
                  try {
                    for (const agent of current.agents) {
                      const response = await apiFetch(
                        `${SERVER_HTTP}/api/channels/${encodeURIComponent(current.channelId)}/members`,
                        {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ agentId: agent.id }),
                        },
                      );
                      if (!response.ok) {
                        const errData = (await response.json().catch(() => null)) as { error?: string } | null;
                        throw new Error(
                          errData?.error ||
                            t('chat:channel.inviteAgentFailed', 'Could not add {agent} to channel', {
                              agent: agent.name,
                            }),
                        );
                      }
                    }
                    const addedIds = current.agents.map((a) => a.id);
                    setChannels((prev) =>
                      prev.map((ch) =>
                        ch.id === current.channelId
                          ? {
                              ...ch,
                              memberIds: Array.from(new Set([...(ch.memberIds ?? []), ...addedIds])),
                            }
                          : ch,
                      ),
                    );
                    if (channelRef.current === current.channelId) {
                      setMembersRevision((revision) => revision + 1);
                    }
                    setMentionInviteDialog(null);
                    setMentionInvitePending(false);
                    current.resolve('invite');
                  } catch (err) {
                    setMentionInvitePending(false);
                    setMentionInviteError(
                      err instanceof Error
                        ? err.message
                        : t('chat:channel.inviteFailedRetry', 'Failed to invite, please retry'),
                    );
                  }
                }}
              >
                {t('chat:channel.inviteAndSend', 'Invite & send')}
              </Button>
            </div>
          }
        >
          {mentionInviteError && (
            <p role="alert" className="text-body" style={{ color: 'var(--text-danger)', margin: '4px 0 0' }}>
              {mentionInviteError}
            </p>
          )}
        </AlertDialog>
      )}

      {/* Channel Lifecycle Confirmation Dialog (Archive / Delete / Leave) */}
      {channelLifecycleDialog && (
        <AlertDialog
          title={
            channelLifecycleDialog.action === 'delete'
              ? t('chat:channel.deleteTitle', 'Delete {channel}?', {
                  channel: getChannelDisplayTitle(channelLifecycleDialog.channel, t),
                })
              : channelLifecycleDialog.action === 'archive'
                ? t('chat:channel.archiveTitle', 'Archive {channel}?', {
                    channel: getChannelDisplayTitle(channelLifecycleDialog.channel, t),
                  })
                : t('chat:channel.leaveTitle', 'Leave {channel}?', {
                    channel: getChannelDisplayTitle(channelLifecycleDialog.channel, t),
                  })
          }
          description={
            channelLifecycleDialog.action === 'delete'
              ? t(
                  'chat:channel.deleteDescription',
                  'Deleting this channel will permanently remove its messages, pins, and member records. This action cannot be undone.',
                )
              : channelLifecycleDialog.action === 'archive'
                ? t(
                    'chat:channel.archiveDescription',
                    'Archiving collapses this channel into the Archived channels list. History is preserved and can be restored anytime.',
                  )
                : t(
                    'chat:channel.leaveDescription',
                    'After leaving, you will no longer receive automatic pushes as a member of this channel. You can rejoin anytime.',
                  )
          }
          pending={channelLifecyclePending}
          onClose={() => setChannelLifecycleDialog(null)}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                variant="quiet"
                size="sm"
                disabled={channelLifecyclePending}
                onClick={() => setChannelLifecycleDialog(null)}
              >
                Cancel
              </Button>
              <Button
                variant={channelLifecycleDialog.action === 'archive' ? 'primary' : 'destructive'}
                size="sm"
                loading={channelLifecyclePending}
                onClick={() => {
                  if (channelLifecycleDialog.action === 'delete') {
                    void handleDeleteChannel(channelLifecycleDialog.channel);
                  } else if (channelLifecycleDialog.action === 'archive') {
                    void handleSetChannelArchived(channelLifecycleDialog.channel, true);
                  } else {
                    void handleLeaveChannel(channelLifecycleDialog.channel);
                  }
                }}
              >
                {channelLifecycleDialog.action === 'delete'
                  ? 'Delete channel'
                  : channelLifecycleDialog.action === 'archive'
                    ? 'Archive channel'
                    : 'Leave channel'}
              </Button>
            </div>
          }
        />
      )}

      {newConversation && <NewConversation key={newConversation}
        participants={participants} currentUserId={currentUserId} onClose={() => setNewConversation(null)}
        openDm={handleOpenDm} />}
      {/* Create Custom Sidebar Section Dialog */}
      {createGroupTarget && (
        <AlertDialog
          title="Create sidebar section"
          description={
            createGroupTarget === 'empty'
              ? t('chat:sidebar.groupConversations', 'Group conversations in your sidebar.')
              : t(
                  'chat:sidebar.createGroupMoveDescription',
                  'Create a custom section and move "{target}" into it.',
                  {
                    target: getChannelDisplayTitle(displayChannel(createGroupTarget), t),
                  },
                )
          }
          pending={creatingGroupPending}
          onClose={() => {
            setCreateGroupTarget(null);
            setNewGroupName('');
          }}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                variant="quiet"
                size="sm"
                disabled={creatingGroupPending}
                onClick={() => {
                  setCreateGroupTarget(null);
                  setNewGroupName('');
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={creatingGroupPending}
                disabled={!newGroupName.trim()}
                onClick={() => void handleCreateSidebarGroup()}
              >
                {createGroupTarget === 'empty' ? 'Create section' : 'Create & Move'}
              </Button>
            </div>
          }
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreateSidebarGroup();
            }}
          >
            <Input
              aria-label={t('common:a11y.sectionName', 'Section name')}
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              placeholder="Section name (e.g. Projects)"
              autoFocus
            />
          </form>
        </AlertDialog>
      )}

      {/* Rename Custom Sidebar Section Dialog */}
      {renameGroupTarget && (
        <AlertDialog
          title="Rename sidebar section"
          description={t('chat:sidebar.renameGroupDescription', 'Rename custom section "{name}".', {
            name: renameGroupTarget.name,
          })}
          pending={renamingGroupPending}
          onClose={() => {
            setRenameGroupTarget(null);
            setRenameGroupName('');
          }}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                variant="quiet"
                size="sm"
                disabled={renamingGroupPending}
                onClick={() => {
                  setRenameGroupTarget(null);
                  setRenameGroupName('');
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={renamingGroupPending}
                disabled={!renameGroupName.trim()}
                onClick={() => void handleRenameSidebarGroup()}
              >
                Save name
              </Button>
            </div>
          }
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRenameSidebarGroup();
            }}
          >
            <Input
              aria-label={t('common:a11y.sectionName', 'Section name')}
              value={renameGroupName}
              onChange={(e) => setRenameGroupName(e.target.value)}
              placeholder="Section name"
              autoFocus
            />
          </form>
        </AlertDialog>
      )}

      {/* Channel Settings Dialog (Rename / Topic / Bot Reply Mode) */}
      {(() => {
        const isTargetUntitled = isUntitledChannel(channelSettingsTarget);
        return (
          <Dialog
            open={channelSettingsOpen}
            size="compact"
            preventClose={settingsPending}
            closeLabel={t('common:actions.close', 'Close')}
            initialFocus={settingsNameInputRef}
            finalFocus={() =>
              channelSettingsTriggerRef.current?.isConnected
                ? channelSettingsTriggerRef.current
                : true
            }
            title={
              channelSettingsTarget
                ? t('chat:channel.settingsTitle', 'Channel settings · {channel}', {
                    channel: getChannelDisplayTitle(channelSettingsTarget, t),
                  })
                : ''
            }
            description={t(
              'chat:channel.settingsDescription',
              'Edit channel name, topic, and bot reply destination policy.',
            )}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                closeChannelSettings();
              }
            }}
            onOpenChangeComplete={(nextOpen) => {
              if (!nextOpen) {
                setChannelSettingsTarget(null);
                setSettingsError(null);
              }
            }}
            actions={
              <>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={settingsPending}
                  onClick={closeChannelSettings}
                >
                  {t('common:actions.cancel', 'Cancel')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={settingsPending}
                  disabled={!isTargetUntitled && !settingsName.trim()}
                  onClick={() => void handleSaveChannelSettings()}
                >
                  {t('chat:channel.saveChanges', 'Save changes')}
                </Button>
              </>
            }
          >
            {channelSettingsTarget && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSaveChannelSettings();
                }}
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span className="text-caption text-subtle">
                    {t('chat:channel.nameLabel', 'Channel name')}
                  </span>
                  <Input
                    ref={settingsNameInputRef}
                    value={settingsName}
                    onChange={(e) => setSettingsName(e.target.value)}
                    placeholder={
                      isTargetUntitled
                        ? t('chat:channel.namePlaceholderUntitled', 'Name this channel (optional)')
                        : t('chat:channel.namePlaceholder', 'channel-name')
                    }
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span className="text-caption text-subtle">
                    {t('chat:channel.topicLabel', 'Topic')}
                  </span>
                  <Input
                    value={settingsTopic}
                    onChange={(e) => setSettingsTopic(e.target.value)}
                    placeholder={t('chat:channel.topicPlaceholder', 'What is this channel about?')}
                  />
                </label>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <span className="text-caption text-subtle">
                    {t('chat:channel.replyMode', 'Reply mode')}
                  </span>
                  <Select
                    variant="compact"
                    label={t('chat:channel.replyMode', 'Reply mode')}
                    value={settingsReplyMode}
                    groups={[
                      {
                        label: t('chat:channel.replyMode', 'Reply mode'),
                        options: [
                          {
                            value: 'follow_source',
                            label: t('chat:channel.replyModeFollowSource', 'Follow message source'),
                          },
                          {
                            value: 'always_thread',
                            label: t('chat:channel.replyModeAlwaysThread', 'Always reply in thread'),
                          },
                          {
                            value: 'always_main',
                            label: t('chat:channel.replyModeAlwaysMain', 'Always reply in channel'),
                          },
                          {
                            value: 'dm_main_channel_thread',
                            label: t(
                              'chat:channel.replyModeDmMainChannelThread',
                              'Reply directly in DM, in thread in channels',
                            ),
                          },
                        ],
                      },
                    ]}
                    onValueChange={(value) => {
                      if (value) setSettingsReplyMode(value);
                    }}
                  />
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <span className="text-caption text-subtle">
                    {t('chat:channel.agentRelayLimit', 'Agent relay limit')}
                  </span>
                  <Select
                    variant="compact"
                    triggerAttributes={{ 'data-testid': 'channel-settings-relay-limit' }}
                    label={t('chat:channel.agentRelayLimit', 'Agent relay limit')}
                    value={settingsMaxAgentMentionHops}
                    groups={[
                      {
                        label: t('chat:channel.agentRelayLimit', 'Agent relay limit'),
                        options: (() => {
                          const presets = [
                            {
                              value: 'default',
                              label: t(
                                'chat:channel.agentRelayLimitDefault',
                                'Default (50 rounds)',
                              ),
                            },
                            {
                              value: '15',
                              label: t('chat:channel.agentRelayLimitCustom', '{count} rounds', {
                                count: 15,
                              }),
                            },
                            {
                              value: '30',
                              label: t('chat:channel.agentRelayLimitCustom', '{count} rounds', {
                                count: 30,
                              }),
                            },
                            {
                              value: '100',
                              label: t('chat:channel.agentRelayLimitCustom', '{count} rounds', {
                                count: 100,
                              }),
                            },
                            {
                              value: '0',
                              label: t('chat:channel.agentRelayLimitDisabled', 'Off (0 rounds)'),
                            },
                          ];
                          if (
                            settingsMaxAgentMentionHops !== 'default' &&
                            !presets.some((opt) => opt.value === settingsMaxAgentMentionHops)
                          ) {
                            const customNum = Number.parseInt(settingsMaxAgentMentionHops, 10);
                            if (Number.isInteger(customNum) && customNum > 0) {
                              presets.splice(1, 0, {
                                value: settingsMaxAgentMentionHops,
                                label: t(
                                  'chat:channel.agentRelayLimitCustom',
                                  '{count} rounds',
                                  { count: customNum },
                                ),
                              });
                            }
                          }
                          return presets;
                        })(),
                      },
                    ]}
                    onValueChange={(value) => {
                      if (value) setSettingsMaxAgentMentionHops(value);
                    }}
                  />
                </div>
                {settingsError && (
                  <div className="text-caption" style={{ color: 'var(--text-danger, #e5484d)' }} role="alert">
                    {settingsError}
                  </div>
                )}
              </form>
            )}
          </Dialog>
        );
      })()}

      {/* Delete Message Confirmation Dialog */}
      {deleteMessageTarget && (
        <AlertDialog
          title="Delete message?"
          description={t(
            'chat:message.deleteDescription',
            'This message will be removed from the channel. This action cannot be undone.',
          )}
          pending={deleteMessagePending}
          onClose={() => setDeleteMessageTarget(null)}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                variant="quiet"
                size="sm"
                disabled={deleteMessagePending}
                onClick={() => setDeleteMessageTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={deleteMessagePending}
                onClick={() => void handleConfirmDeleteMessage()}
              >
                Delete message
              </Button>
            </div>
          }
        >
          <div
            className="text-caption text-secondary"
            style={{
              padding: '8px 10px',
              borderRadius: 'var(--radius-sm, 6px)',
              background: 'var(--surface-inset-subtle)',
              maxHeight: 80,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {deleteMessageTarget.content.trim().slice(0, 160) || '[Attachment]'}
          </div>
        </AlertDialog>
      )}

      {/* Buzz In-App Media Viewer — always mounted so AnimatePresence runs enter & exit transitions */}
      <Suspense fallback={null}>
        <BuzzMediaViewer
          selection={mediaViewer}
          serverHttp={SERVER_HTTP}
          onSelectId={(selectedId) =>
            setMediaViewer((prev) => (prev ? { ...prev, selectedId } : null))
          }
          onClose={() => setMediaViewer(null)}
        />
      </Suspense>

      {/* Phase 2 Auth & Community Dialogs */}
      {profileSettingsMounted && (
        <Suspense fallback={null}>
          <ProfileSettingsDialog
            open={showProfileSettings}
            user={auth.user}
            onOpenChange={setShowProfileSettings}
            onSaved={async () => {
              await auth.refreshSession();
            }}
          />
        </Suspense>
      )}
      {communityMembersMounted && (
        <Suspense fallback={null}>
          <CommunityMembersDialog
            open={showCommunityMembers}
            activeOrg={auth.activeOrg}
            currentUserId={auth.user?.id}
            onOpenChange={setShowCommunityMembers}
          />
        </Suspense>
      )}
      {createCommunityMounted && (
        <Suspense fallback={null}>
          <CreateCommunityDialog
            open={showCreateCommunity}
            onOpenChange={setShowCreateCommunity}
            onCreated={async (orgId) => {
              await auth.refreshOrganizations();
              await auth.switchOrganization(orgId);
            }}
          />
        </Suspense>
      )}
    </div>
    </SlashCommandProvider>
    </TurnUsageProvider>
  );
}
