import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@bubai/i18n';
import {
  ArrowLeftIcon,
  ArrowSquareOutIcon,
  ArrowsClockwiseIcon,
  ChatsCircleIcon,
  CheckIcon,
  CopyIcon,
  LinkIcon,
  PaperclipIcon,
  PlusIcon,
  RobotIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  ThreadIcon,
} from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import { SearchField } from '../../design-system/ui/SearchField';
import { Select } from '../../design-system/ui/Select';
import { Switch } from '../../design-system/ui/Switch';
import { Tabs } from '../../design-system/ui/Tabs';
import { Textarea } from '../../design-system/ui/Textarea';
import { writeClipboardText } from '../../shared/clipboard';
import { useLocale } from '../../shared/i18n';
import { AgentProgressCard } from '../messages/AgentProgressCard';
import { BuzzMessageMarkdown } from '../messages/BuzzMessageMarkdown';
import { MessageDeliverablesBar } from '../messages/MessageDeliverablesBar';
import type { Participant } from '../messages/types';
import {
  handleAttachmentDownloadClick,
  resolveAttachmentSource,
  UploadImage,
} from '../messages/upload-image';
import { getWorkshopKindAdapter } from './adapters';
import {
  BRIDGE_CONTEXT_HISTORY_MAX,
  BRIDGE_CONTEXT_HISTORY_MIN,
  BRIDGE_SYSTEM_PROMPT_MAX_CHARS,
  buildBindingPolicyPatch,
  countBindingPolicyOverrides,
  createPolicyFormState,
  createResetPolicyFormState,
  filterBridgeBindings,
  INHERIT_SENTINEL,
  isPolicyFormDirty,
  normalizeBridgeChatType,
  resolveBridgeInstallationDefaults,
  resolveBridgeMessageDisplay,
  shouldAutoOpenPolicyPanel,
  type BridgePolicyFormState,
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
  error: string | null;
  messages: WorkshopBridgeMessage[];
  loaded: boolean;
}

export interface ImBridgeWorkspaceProps {
  serverHttp: string;
  plugin: WorkshopPluginManifest;
  installation: WorkshopInstallation;
  pluginInstallations: readonly WorkshopInstallation[];
  agents: readonly Participant[];
  onTryAgent?: (agent: Participant, draftPrompt?: string) => void;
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
  onTryAgent,
  onSelectInstallation,
  onInstallAnother,
  onBack,
  onChanged,
}: ImBridgeWorkspaceProps) {
  const { t } = useTranslation('agents');
  const { locale } = useLocale();

  const [activeTab, setActiveTab] = useState<BridgeWorkspaceTab>('chats');
  const [bindings, setBindings] = useState<WorkshopBridgeBinding[]>([]);
  const [loadingBindings, setLoadingBindings] = useState(true);
  const [bindingsError, setBindingsError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedBindingId, setSelectedBindingId] = useState<string | null>(null);
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list');

  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{
    tone: 'neutral' | 'success' | 'error';
    text: string;
  } | null>(null);

  const [policyOpen, setPolicyOpen] = useState(false);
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
  const [detailNotice, setDetailNotice] = useState<{
    tone: 'success' | 'error';
    text: string;
  } | null>(null);
  const [copiedChatId, setCopiedChatId] = useState(false);

  const [messages, setMessages] = useState<WorkshopBridgeMessage[]>([]);
  const [messagesHasMore, setMessagesHasMore] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [messagesError, setMessagesError] = useState<string | null>(null);

  const [expandedThreads, setExpandedThreads] = useState<Record<string, boolean>>({});
  const [threadStates, setThreadStates] = useState<Record<string, ThreadRepliesState>>({});

  const bindingsReqRef = useRef(0);
  const messagesReqRef = useRef(0);
  const lastSelectedIdRef = useRef<string | null>(null);

  const adapter = useMemo(() => getWorkshopKindAdapter(plugin.kind), [plugin.kind]);
  const resolvedStatus = useMemo(
    () => adapter.resolveStatus(installation, plugin, agents),
    [adapter, installation, plugin, agents],
  );
  const defaults = useMemo(
    () => resolveBridgeInstallationDefaults(installation),
    [installation],
  );

  const agentNameById = useMemo(
    () => new Map(agents.map((a) => [a.id, a.name])),
    [agents],
  );
  const participantMap = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );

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
    setMobileView('list');
    setSearchQuery('');
    setSyncNotice(null);
    setDetailNotice(null);
    setPolicyFeedback(null);
    setMessages([]);
    setMessagesHasMore(false);
    setExpandedThreads({});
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

  const loadMessages = useCallback(
    async (bindingId: string) => {
      const reqId = ++messagesReqRef.current;
      setLoadingMessages(true);
      setMessagesError(null);
      try {
        const res = await fetchWorkshopBindingMessages(
          serverHttp,
          installation.id,
          bindingId,
          { limit: 50 },
        );
        if (reqId !== messagesReqRef.current) return;
        setMessages(res.messages ?? []);
        setMessagesHasMore(Boolean(res.hasMore));
      } catch (err) {
        if (reqId !== messagesReqRef.current) return;
        setMessagesError(
          t('agents:workshop.bridge.messages.loadFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        if (reqId === messagesReqRef.current) {
          setLoadingMessages(false);
        }
      }
    },
    [installation.id, serverHttp, t],
  );

  useEffect(() => {
    const nextId = selectedBinding?.id ?? null;
    if (lastSelectedIdRef.current === nextId) return;
    lastSelectedIdRef.current = nextId;

    setDetailNotice(null);
    setPolicyFeedback(null);
    setExpandedThreads({});
    setThreadStates({});
    setCopiedChatId(false);

    if (!selectedBinding) {
      setMessages([]);
      setMessagesHasMore(false);
      setMessagesError(null);
      setPolicyOpen(false);
      setPolicyForm(createResetPolicyFormState());
      return;
    }

    setPolicyForm(createPolicyFormState(selectedBinding));
    setPolicyOpen(shouldAutoOpenPolicyPanel(selectedBinding));
    void loadMessages(selectedBinding.id);
  }, [selectedBinding, loadMessages]);

  const filteredBindings = useMemo(
    () => filterBridgeBindings(bindings, searchQuery, agentNameById),
    [bindings, searchQuery, agentNameById],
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
    window.setTimeout(() => setCopiedChatId(false), 1500);
  };

  const handleToggleThread = async (rootMessageId: string) => {
    if (!selectedBinding) return;
    const nextExpanded = !expandedThreads[rootMessageId];
    setExpandedThreads((prev) => ({ ...prev, [rootMessageId]: nextExpanded }));
    if (!nextExpanded) return;

    const existing = threadStates[rootMessageId];
    if (existing?.loaded || existing?.loading) return;

    setThreadStates((prev) => ({
      ...prev,
      [rootMessageId]: { loading: true, error: null, messages: [], loaded: false },
    }));
    try {
      const res = await fetchWorkshopBindingMessages(
        serverHttp,
        installation.id,
        selectedBinding.id,
        { limit: 50, threadId: rootMessageId },
      );
      setThreadStates((prev) => ({
        ...prev,
        [rootMessageId]: {
          loading: false,
          error: null,
          messages: res.messages ?? [],
          loaded: true,
        },
      }));
    } catch (err) {
      setThreadStates((prev) => ({
        ...prev,
        [rootMessageId]: {
          loading: false,
          error: t('agents:workshop.bridge.messages.loadRepliesFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
          messages: [],
          loaded: false,
        },
      }));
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

  const chatTypeLabel = (rawType: string): string => {
    const normalized = normalizeBridgeChatType(rawType);
    return t(`agents:workshop.bridge.chatTypes.${normalized}`);
  };

  const defaultBotLabel = defaults.defaultBotId
    ? (agentNameById.get(defaults.defaultBotId) ?? defaults.defaultBotId)
    : t('agents:workshop.bridge.policy.botUnset');

  const botSelectOptions = useMemo(() => {
    const options = [
      {
        value: INHERIT_SENTINEL,
        label: t('agents:workshop.bridge.policy.inheritOption', {
          value: defaultBotLabel,
        }),
      },
      ...agents.map((a) => ({ value: a.id, label: a.name })),
    ];
    if (
      policyForm.botId !== INHERIT_SENTINEL &&
      !options.some((opt) => opt.value === policyForm.botId)
    ) {
      options.push({ value: policyForm.botId, label: policyForm.botId });
    }
    return options;
  }, [agents, defaultBotLabel, policyForm.botId, t]);

  const selectedOverrideCount = selectedBinding
    ? countBindingPolicyOverrides(selectedBinding)
    : 0;
  const policyDirty = selectedBinding
    ? isPolicyFormDirty(policyForm, selectedBinding)
    : false;
  const canResetPolicy =
    selectedOverrideCount > 0 ||
    JSON.stringify(policyForm) !== JSON.stringify(createResetPolicyFormState());

  const renderMessageContent = (msg: WorkshopBridgeMessage) => {
    const { senderName, bodyContent } = resolveBridgeMessageDisplay(
      msg,
      agentNameById,
      t('agents:workshop.bridge.messages.unknownHuman'),
    );
    const hasText = bodyContent.trim().length > 0;
    const attachments = msg.attachments ?? [];
    const reactions = msg.reactions ?? [];

    return (
      <>
        <div className={styles.messageHeader}>
          <span className={styles.senderName}>
            {msg.senderRole === 'agent' && (
              <RobotIcon
                size={13}
                aria-hidden="true"
                className={styles.senderAgentIcon}
              />
            )}
            <span>{senderName}</span>
          </span>
          <time className={styles.messageTime}>
            {formatDateTime(locale, msg.createdAt)}
          </time>
        </div>

        <div className={styles.messageBody}>
          {msg.card && (
            <AgentProgressCard
              card={msg.card}
              createdAt={msg.createdAt}
              sessionId={msg.botmuxSessionId}
              hasContent={hasText}
            />
          )}

          {hasText && (
            <BuzzMessageMarkdown
              content={bodyContent}
              mentions={msg.mentions}
              participantMap={participantMap}
              attachments={attachments}
              serverHttp={serverHttp}
            />
          )}

          {hasText && <MessageDeliverablesBar content={bodyContent} />}

          {attachments.length > 0 && (
            <div className={styles.attachmentsRow}>
              {attachments.map((att) => {
                const resolvedUrl = resolveAttachmentSource(att.url, serverHttp);
                if (!resolvedUrl) return null;
                if (att.mimeType?.startsWith('image/')) {
                  return (
                    <a
                      key={att.id}
                      href={resolvedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.attachmentImageLink}
                      aria-label={t(
                        'agents:workshop.bridge.messages.attachmentDownload',
                        { name: att.name },
                      )}
                      onClick={(event) =>
                        handleAttachmentDownloadClick(event, resolvedUrl, att.name)
                      }
                    >
                      <UploadImage
                        src={att.url}
                        serverHttp={serverHttp}
                        alt={att.name}
                        className={styles.attachmentImage}
                      />
                    </a>
                  );
                }
                return (
                  <a
                    key={att.id}
                    href={resolvedUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.attachmentChip}
                    title={att.name}
                    onClick={(event) =>
                      handleAttachmentDownloadClick(event, resolvedUrl, att.name)
                    }
                  >
                    <PaperclipIcon size={13} aria-hidden="true" />
                    <span className={styles.attachmentName}>{att.name}</span>
                    <ArrowSquareOutIcon size={11} aria-hidden="true" />
                  </a>
                );
              })}
            </div>
          )}

          {reactions.length > 0 && (
            <div className={styles.reactionsRow}>
              {reactions.map((group) => (
                <span key={group.emoji} className={styles.reactionItem}>
                  <span>{group.emoji}</span>
                  <span>{group.userIds.length}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      </>
    );
  };

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className={styles.workspace}
      data-bridge-workspace="true"
    >
      {/* Top navigation bar */}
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

            <IconButton
              size="sm"
              aria-label={t('agents:workshop.bridge.newInstance')}
              title={t('agents:workshop.bridge.newInstance')}
              icon={<PlusIcon size={15} aria-hidden="true" />}
              onClick={onInstallAnother}
            />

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

      {/* Tab 1: Chats (Two-pane split) */}
      {activeTab === 'chats' && (
        <div className={styles.chatsSplit} data-mobile-view={mobileView}>
          {/* Left pane: Search + Sync + Chat list */}
          <aside className={styles.chatListPane}>
            <div className={styles.chatListControls}>
              <SearchField
                variant="default"
                label={t('agents:workshop.bridge.searchLabel')}
                placeholder={t('agents:workshop.bridge.searchPlaceholder')}
                value={searchQuery}
                onValueChange={setSearchQuery}
              />

              <div className={styles.chatListToolbar}>
                {searchQuery.trim().length > 0 && (
                  <span className={styles.chatListCount}>
                    {filteredBindings.length} / {bindings.length}
                  </span>
                )}
                <Button
                  variant="subtle"
                  size="sm"
                  data-testid="bridge-sync-chats-btn"
                  loading={syncing}
                  onClick={() => void handleSyncChats()}
                >
                  <ArrowsClockwiseIcon size={13} aria-hidden="true" />
                  {syncing
                    ? t('agents:workshop.bridge.syncingChats')
                    : t('agents:workshop.bridge.syncChats')}
                </Button>
              </div>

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
                <div className={styles.messagesState}>
                  {t('agents:workshop.bridge.loadingChats')}
                </div>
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
                        onClick={() => setSearchQuery('')}
                      >
                        {t('agents:workshop.bridge.clearFilter')}
                      </Button>
                    }
                  />
                </div>
              ) : (
                filteredBindings.map((binding) => {
                  const isSelected = binding.id === selectedBindingId;
                  const chatName = binding.externalChatName || binding.externalChatId;
                  const botLabel = binding.effectiveBotId
                    ? (agentNameById.get(binding.effectiveBotId) ?? binding.effectiveBotId)
                    : t('agents:workshop.bridge.unassignedBot');

                  return (
                    <button
                      key={binding.id}
                      type="button"
                      className={styles.chatRow}
                      data-testid="bridge-chat-item"
                      data-selected={isSelected ? 'true' : undefined}
                      data-disabled={!binding.enabled ? 'true' : undefined}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => {
                        setSelectedBindingId(binding.id);
                        setMobileView('detail');
                      }}
                    >
                      <div className={styles.chatRowTop}>
                        <span className={styles.chatRowName}>{chatName}</span>
                        <span className={styles.chatRowCount}>
                          {t('agents:workshop.bridge.messageCount', {
                            count: binding.messageCount,
                          })}
                        </span>
                      </div>

                      <div className={styles.chatRowMeta}>
                        <span>{chatTypeLabel(binding.chatType)}</span>
                        <span className={styles.metaSep} aria-hidden="true">
                          ·
                        </span>
                        <span className={styles.chatRowMetaText}>{botLabel}</span>
                        {!binding.enabled && (
                          <>
                            <span className={styles.metaSep} aria-hidden="true">
                              ·
                            </span>
                            <span className={styles.chatRowPaused}>
                              {t('agents:workshop.bridge.disabledBadge')}
                            </span>
                          </>
                        )}
                      </div>

                      {binding.lastMessagePreview && (
                        <span className={styles.chatRowPreview}>
                          {binding.lastMessagePreview}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right pane: Selected chat header + Policy panel + Message stream */}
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
                  <div className={styles.detailTitleBlock}>
                    <div className={styles.detailTitleRow}>
                      <button
                        type="button"
                        className={styles.mobileBackButton}
                        onClick={() => setMobileView('list')}
                      >
                        <ArrowLeftIcon size={14} aria-hidden="true" />
                        <span>{t('agents:workshop.bridge.backToChats')}</span>
                      </button>
                      <h2 className={styles.detailTitle}>
                        {selectedBinding.externalChatName ||
                          selectedBinding.externalChatId}
                      </h2>
                      <span className={styles.detailTypeText}>
                        {chatTypeLabel(selectedBinding.chatType)}
                      </span>
                    </div>

                    <div className={styles.detailSubRow}>
                      <button
                        type="button"
                        className={styles.chatIdButton}
                        title={t('agents:workshop.bridge.copyChatId')}
                        onClick={() =>
                          handleCopyChatId(selectedBinding.externalChatId)
                        }
                      >
                        <span>{selectedBinding.externalChatId}</span>
                        {copiedChatId ? (
                          <CheckIcon size={12} aria-hidden="true" />
                        ) : (
                          <CopyIcon size={12} aria-hidden="true" />
                        )}
                      </button>

                      <span className={styles.metaSep} aria-hidden="true">
                        ·
                      </span>

                      {selectedBinding.isIsolated ? (
                        <span className={styles.isolationStatus}>
                          <ShieldIcon size={13} aria-hidden="true" />
                          <span>{t('agents:workshop.bridge.isolatedStatus')}</span>
                        </span>
                      ) : (
                        <>
                          <span className={styles.isolationStatus}>
                            <LinkIcon size={13} aria-hidden="true" />
                            <span>{t('agents:workshop.bridge.linkedStatus')}</span>
                          </span>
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
                        </>
                      )}
                    </div>
                  </div>

                  <div className={styles.detailActions}>
                    <div className={styles.enabledControl}>
                      <span className={styles.enabledText}>
                        {selectedBinding.enabled
                          ? t('agents:workshop.bridge.enabledLabel')
                          : t('agents:workshop.bridge.disabledLabel')}
                      </span>
                      <Switch
                        data-testid="bridge-chat-enabled-switch"
                        aria-label={t('agents:workshop.bridge.enabledSwitchLabel', {
                          name:
                            selectedBinding.externalChatName ||
                            selectedBinding.externalChatId,
                        })}
                        checked={selectedBinding.enabled}
                        disabled={togglingEnabled}
                        onCheckedChange={(checked) =>
                          void handleToggleEnabled(checked)
                        }
                      />
                    </div>

                    <Button
                      variant={policyOpen ? 'outline' : 'subtle'}
                      size="sm"
                      data-testid="bridge-chat-policy-toggle"
                      aria-expanded={policyOpen}
                      onClick={() => setPolicyOpen((prev) => !prev)}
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

                    <IconButton
                      size="sm"
                      aria-label={t('agents:workshop.bridge.refreshMessages')}
                      title={t('agents:workshop.bridge.refreshMessages')}
                      icon={<ArrowsClockwiseIcon size={15} aria-hidden="true" />}
                      disabled={loadingMessages}
                      onClick={() => {
                        setExpandedThreads({});
                        setThreadStates({});
                        void loadMessages(selectedBinding.id);
                      }}
                    />
                  </div>
                </div>

                {!selectedBinding.enabled && (
                  <div className={styles.detailBannerStrip} role="status">
                    {t('agents:workshop.bridge.messages.disabledNotice')}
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

                {policyOpen && (
                  <div
                    className={styles.policyPanel}
                    data-testid="bridge-chat-policy-panel"
                  >
                    <div className={styles.policyHeader}>
                      <h3 className={styles.policyHeading}>
                        {t('agents:workshop.bridge.policy.heading')}
                      </h3>
                      <p className={styles.policyHint}>
                        {t('agents:workshop.bridge.policy.summaryHint')}
                      </p>
                    </div>

                    <div className={styles.policyGrid}>
                      <Select
                        variant="field"
                        id="bridge-policy-bot"
                        label={t('agents:workshop.bridge.policy.botLabel')}
                        value={policyForm.botId}
                        groups={[{ label: '', options: botSelectOptions }]}
                        onValueChange={(next) =>
                          setPolicyForm((prev) => ({ ...prev, botId: next }))
                        }
                      />

                      <Select
                        variant="field"
                        id="bridge-policy-trigger"
                        label={t('agents:workshop.bridge.policy.triggerModeLabel')}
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
                                    value: triggerModeLabel(defaults.groupTrigger),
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
                          setPolicyForm((prev) => ({ ...prev, triggerMode: next }))
                        }
                      />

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

                      <Select
                        variant="field"
                        id="bridge-policy-reply-target"
                        label={t('agents:workshop.bridge.policy.replyTargetLabel')}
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
                                    value: replyTargetLabel(defaults.replyTarget),
                                  },
                                ),
                              },
                              {
                                value: 'reply_quote',
                                label: replyTargetLabel('reply_quote'),
                              },
                              {
                                value: 'thread',
                                label: replyTargetLabel('thread'),
                              },
                              { value: 'chat', label: replyTargetLabel('chat') },
                            ],
                          },
                        ]}
                        onValueChange={(next) =>
                          setPolicyForm((prev) => ({ ...prev, replyTarget: next }))
                        }
                      />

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
                                      ? t('agents:workshop.bridge.policy.reactionsOn')
                                      : t('agents:workshop.bridge.policy.reactionsOff'),
                                  },
                                ),
                              },
                              {
                                value: 'true',
                                label: t('agents:workshop.bridge.policy.reactionsOn'),
                              },
                              {
                                value: 'false',
                                label: t('agents:workshop.bridge.policy.reactionsOff'),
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

                      <div className={styles.policyField}>
                        <div className={styles.policyLabelRow}>
                          <label
                            className={styles.policyLabel}
                            htmlFor="bridge-policy-context-limit"
                          >
                            {t('agents:workshop.bridge.policy.contextLimitLabel')}
                          </label>
                          <span className={styles.policyFieldMeta}>
                            {t('agents:workshop.bridge.policy.contextLimitHint')}
                          </span>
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
                    </div>

                    <div className={styles.policyField}>
                      <div className={styles.policyLabelRow}>
                        <label
                          className={styles.policyLabel}
                          htmlFor="bridge-policy-system-prompt"
                        >
                          {t('agents:workshop.bridge.policy.systemPromptLabel')}
                        </label>
                        <span className={styles.policyFieldMeta}>
                          {policyForm.systemPromptAppend.length} /{' '}
                          {BRIDGE_SYSTEM_PROMPT_MAX_CHARS}
                        </span>
                      </div>
                      <Textarea
                        id="bridge-policy-system-prompt"
                        surface="inset"
                        rows={2}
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

                    <div className={styles.policyFooter}>
                      <div className={styles.policyActions}>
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
                        <Button
                          variant="quiet"
                          size="sm"
                          disabled={savingPolicy || !canResetPolicy}
                          onClick={() => void handleResetPolicy()}
                        >
                          {t('agents:workshop.bridge.policy.resetAll')}
                        </Button>
                      </div>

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
                  </div>
                )}

                {/* Messages stream */}
                <div
                  className={styles.messagesWrap}
                  data-testid="bridge-chat-messages"
                >
                  <div className={styles.messagesInner}>
                    {loadingMessages ? (
                      <div className={styles.messagesState}>
                        {t('agents:workshop.bridge.messages.loading')}
                      </div>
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
                    ) : messages.length === 0 ? (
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
                      <>
                        {messagesHasMore && (
                          <p className={styles.truncatedNote}>
                            {t('agents:workshop.bridge.messages.truncatedNotice', {
                              count: messages.length,
                            })}
                          </p>
                        )}

                        {messages.map((msg) => {
                          const replyCount =
                            msg.threadReplyCount ?? msg.replyCount ?? 0;
                          const isThreadOpen = Boolean(expandedThreads[msg.id]);
                          const threadState = threadStates[msg.id];

                          return (
                            <article key={msg.id} className={styles.messageRow}>
                              {renderMessageContent(msg)}

                              {replyCount > 0 && (
                                <div className={styles.threadToggleRow}>
                                  <button
                                    type="button"
                                    className={styles.threadToggleButton}
                                    aria-expanded={isThreadOpen}
                                    onClick={() => void handleToggleThread(msg.id)}
                                  >
                                    <ThreadIcon size={13} aria-hidden="true" />
                                    <span>
                                      {isThreadOpen
                                        ? t(
                                            'agents:workshop.bridge.messages.hideThreadReplies',
                                          )
                                        : t(
                                            'agents:workshop.bridge.messages.threadReplies',
                                            { count: replyCount },
                                          )}
                                    </span>
                                  </button>

                                  {isThreadOpen && (
                                    <div className={styles.threadReplies}>
                                      {threadState?.loading ? (
                                        <div className={styles.threadStatusText}>
                                          {t(
                                            'agents:workshop.bridge.messages.loadingReplies',
                                          )}
                                        </div>
                                      ) : threadState?.error ? (
                                        <div
                                          className={styles.threadStatusText}
                                          data-tone="error"
                                          role="alert"
                                        >
                                          {threadState.error}
                                        </div>
                                      ) : (
                                        (threadState?.messages ?? []).map((reply) => (
                                          <div
                                            key={reply.id}
                                            className={styles.threadReplyItem}
                                          >
                                            {renderMessageContent(reply)}
                                          </div>
                                        ))
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}
                            </article>
                          );
                        })}
                      </>
                    )}
                  </div>
                </div>
              </>
            )}
          </section>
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
