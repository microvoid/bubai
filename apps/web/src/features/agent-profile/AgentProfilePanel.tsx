import { motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../auth/auth-client';
import { AgentSchedulesTab } from '../schedules/AgentSchedulesTab';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Avatar } from '../../design-system/ui/Avatar';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { InlineHeader } from '../../design-system/ui/Header';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { Switch } from '../../design-system/ui/Switch';
import { Tabs, type TabItem } from '../../design-system/ui/Tabs';
import { Textarea } from '../../design-system/ui/Textarea';
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ArrowsClockwiseIcon,
  ChatCircleIcon,
  ClockIcon,
  CopyIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  HashIcon,
  PlusIcon,
  RobotIcon,
  TerminalWindowIcon,
  TrashIcon,
  UsersPlusIcon,
  WrenchIcon,
  XIcon,
} from '../../design-system/icons/index';
import { writeClipboardText } from '../../shared/clipboard';
import { AgentAvatarDialog } from './AgentAvatarDialog';
import { HarnessIcon } from './HarnessIcon';
import { ProfileBackdrop } from './ProfileBackdrop';
import hero from './ProfileHero.module.css';
import styles from './AgentProfilePanel.module.css';
import type {
  AgentDetail,
  AgentProfileTab,
  AgentProfileView,
  AgentSessionItem,
  AgentUpdateInput,
} from './types';

interface ChannelSummary {
  id: string;
  name: string;
  topic: string;
  kind?: 'channel' | 'dm';
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

function sessionLifecycleState(session: AgentSessionItem): string {
  return session.state || session.status || 'active';
}

function sessionActivityScore(s: AgentSessionItem): number {
  if (typeof s.lastActivityAt === 'number') return s.lastActivityAt;
  if (typeof s.lastMessageAt === 'number') return s.lastMessageAt;
  if (typeof s.spawnedAt === 'number') return s.spawnedAt;
  if (typeof s.createdAt === 'number') return s.createdAt;
  if (typeof s.createdAt === 'string') {
    const parsed = Date.parse(s.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function AgentProfilePanel({
  agentId,
  activeChannelId,
  currentUserId,
  serverHttp,
  allChannels,
  onClose,
  onOpenDm,
  onOpenChannel,
  onOpenTerminal,
  onUploadFile,
  onAgentUpdated,
  onDirtyChange,
  onChannelMembersChanged,
  onOpenMessage,
  scheduleRefreshSignal,
}: {
  agentId: string;
  activeChannelId?: string;
  currentUserId: string;
  serverHttp: string;
  allChannels: readonly ChannelSummary[];
  onClose: () => void;
  onOpenDm: (agentId: string) => void;
  onOpenChannel: (channelId: string) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onOpenTerminal: (sessionId: string, context?: { agentId?: string; channelId?: string }) => void;
  onUploadFile?: (file: File) => Promise<{ url?: string } | null>;
  onAgentUpdated?: (updated: AgentDetail) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onChannelMembersChanged?: (channelId: string) => void;
  scheduleRefreshSignal?: number;
}) {
  const reducedMotion = useReducedMotion();
  const identityTransition = {
    duration:
      reducedMotion ||
      document.documentElement.hasAttribute('data-keyboard-navigation')
        ? 0
        : 0.22,
    ease: [0.23, 1, 0.32, 1] as const,
  };

  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<AgentProfileTab>('identity');
  const [view, setView] = useState<AgentProfileView>('summary');
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Inline Identity drafts (Description + Instructions) matching Buzz AgentInstructions + AgentSaveFooter
  const [draftDescription, setDraftDescription] = useState('');
  const [draftInstructions, setDraftInstructions] = useState('');
  const [pendingLeave, setPendingLeave] = useState<{
    description: string;
    proceed: () => void;
  } | null>(null);

  // Inline name editing (matches Buzz AgentDetails)
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [namePending, setNamePending] = useState(false);
  const [nameError, setNameError] = useState('');
  const nameInput = useRef<HTMLInputElement>(null);
  const identityMenu = useRef<HTMLButtonElement>(null);
  const nameMessageId = useId();

  // Copy Agent ID feedback (matches Buzz Public key copy)
  const [copiedId, setCopiedId] = useState(false);
  const [copyError, setCopyError] = useState('');

  // Add to channel state
  const [selectedAddChannelId, setSelectedAddChannelId] = useState('');

  // Focused session history state
  const [historySessionId, setHistorySessionId] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyContent, setHistoryContent] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  const loadAgent = useCallback(
    async (clearPrevious = false) => {
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (clearPrevious) {
        setAgent(null);
        setAvatarOpen(false);
        setArchiveConfirmOpen(false);
        setEditingName(false);
        setPendingLeave(null);
      }
      setLoading(true);
      setError(null);
      setActionError(null);
      try {
        const res = await apiFetch(
          `${serverHttp}/api/agents/${encodeURIComponent(agentId)}?userId=${encodeURIComponent(currentUserId)}`,
          { signal: controller.signal },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { agent?: AgentDetail };
        if (!data.agent) throw new Error('Agent not found');
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setAgent(data.agent);
        setDraftDescription(data.agent.description);
        setDraftInstructions(data.agent.systemPrompt);
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setAgent(null);
        setError(err instanceof Error ? err.message : '加载 Agent 详情失败');
      } finally {
        if (seq === requestSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [agentId, currentUserId, serverHttp],
  );

  useEffect(() => {
    setView('summary');
    setTab('identity');
    setHistorySessionId(null);
    setHistoryContent(null);
    setEditingName(false);
    setNameError('');
    void loadAgent(true);
    return () => {
      activeAbortRef.current?.abort();
    };
  }, [agentId, loadAgent]);

  useEffect(() => {
    if (!editingName) return;
    const frame = requestAnimationFrame(() => {
      const input = nameInput.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [editingName]);

  useEffect(() => {
    if (!copiedId) return;
    const timer = setTimeout(() => setCopiedId(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedId]);

  const identityDirty = Boolean(
    agent &&
      (draftDescription !== agent.description ||
        draftInstructions !== agent.systemPrompt),
  );
  const nameDirty = Boolean(agent && editingName && draftName !== agent.name);
  const hasUnsaved = identityDirty || nameDirty;

  useEffect(() => {
    onDirtyChange?.(hasUnsaved);
    return () => onDirtyChange?.(false);
  }, [hasUnsaved, onDirtyChange]);

  const discardIdentityDrafts = () => {
    if (!agent) return;
    setDraftDescription(agent.description);
    setDraftInstructions(agent.systemPrompt);
    setEditingName(false);
    setNameError('');
  };

  const guardUnsaved = (description: string, proceed: () => void) => {
    if (saving || namePending) return;
    if (hasUnsaved) {
      setPendingLeave({ description, proceed });
      return;
    }
    proceed();
  };

  const handleTabChange = (nextTab: AgentProfileTab) => {
    if (nextTab === tab) return;
    guardUnsaved('Your unsaved changes will be lost if you switch tabs.', () => {
      discardIdentityDrafts();
      setTab(nextTab);
    });
  };

  const handleClosePanel = () => {
    guardUnsaved(
      `Your unsaved changes to ${agent?.name || 'this agent'} will be lost.`,
      () => {
        discardIdentityDrafts();
        onClose();
      },
    );
  };

  const handleSaveIdentityDrafts = async () => {
    if (!agent || !identityDirty || saving) return;
    try {
      await handlePatchAgent({
        description: draftDescription.trim().slice(0, 280) || null,
        systemPrompt: draftInstructions,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '保存失败');
    }
  };

  const sortedSessions: AgentSessionItem[] = useMemo(() => {
    if (!agent) return [];
    const activeChannelSessionId = activeChannelId
      ? agent.channels.find((c) => c.channelId === activeChannelId)?.sessionId
      : undefined;
    const matchesActiveChannel = (s: AgentSessionItem) =>
      Boolean(
        activeChannelId &&
          (s.channelId === activeChannelId ||
            (activeChannelSessionId && s.sessionId === activeChannelSessionId)),
      );

    return [...agent.sessions].sort((a, b) => {
      const aMatch = matchesActiveChannel(a) ? 1 : 0;
      const bMatch = matchesActiveChannel(b) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;

      const aState = sessionLifecycleState(a);
      const bState = sessionLifecycleState(b);
      const aLive = aState !== 'closed' && aState !== 'offline' ? 1 : 0;
      const bLive = bState !== 'closed' && bState !== 'offline' ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;

      return sessionActivityScore(b) - sessionActivityScore(a);
    });
  }, [agent, activeChannelId]);

  const primarySession: AgentSessionItem | undefined = sortedSessions[0];

  const unjoinedChannels = useMemo(() => {
    if (!agent) return [];
    const joinedIds = new Set(agent.channels.map((c) => c.channelId));
    return allChannels.filter((c) => c.kind !== 'dm' && !joinedIds.has(c.id));
  }, [agent, allChannels]);

  useEffect(() => {
    if (
      unjoinedChannels.length > 0 &&
      !unjoinedChannels.some((c) => c.id === selectedAddChannelId)
    ) {
      setSelectedAddChannelId(unjoinedChannels[0].id);
    } else if (unjoinedChannels.length === 0) {
      setSelectedAddChannelId('');
    }
  }, [unjoinedChannels, selectedAddChannelId]);

  const handlePatchAgent = async (input: AgentUpdateInput) => {
    if (!agent || agent.id !== agentId) return;
    setSaving(true);
    setActionError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/agents/${encodeURIComponent(agent.id)}?userId=${encodeURIComponent(currentUserId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
      if (!res.ok) throw new Error(`保存失败 (HTTP ${res.status})`);
      const data = (await res.json()) as { agent?: AgentDetail };
      if (data.agent && data.agent.id === agentId) {
        setAgent(data.agent);
        setDraftDescription(data.agent.description);
        setDraftInstructions(data.agent.systemPrompt);
        onAgentUpdated?.(data.agent);
      }
    } finally {
      setSaving(false);
    }
  };

  const finishNameEdit = () => {
    setEditingName(false);
    setNameError('');
    requestAnimationFrame(() => identityMenu.current?.focus());
  };

  const startNameEdit = () => {
    if (!agent) return;
    setDraftName(agent.name);
    setNameError('');
    setEditingName(true);
  };

  const saveName = async () => {
    if (namePending || !agent) return;
    const trimmed = draftName.trim();
    if (!trimmed) {
      setNameError('Add a name to save your agent');
      nameInput.current?.focus();
      return;
    }
    setNamePending(true);
    setNameError('');
    try {
      await handlePatchAgent({ displayName: trimmed });
      finishNameEdit();
    } catch (err) {
      setNameError(err instanceof Error ? err.message : String(err));
    } finally {
      setNamePending(false);
    }
  };

  const handleSessionAction = async (
    sessionId: string,
    op: 'restart' | 'close' | 'resume',
  ) => {
    const key = `${sessionId}:${op}`;
    setBusyKey(key);
    setActionError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/sessions/${encodeURIComponent(sessionId)}/${op}`,
        { method: 'POST' },
      );
      if (!res.ok) throw new Error(`操作 ${op} 失败 (HTTP ${res.status})`);
      await loadAgent();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `操作 ${op} 失败`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenHistory = async (sessionId: string) => {
    setHistorySessionId(sessionId);
    setView('session-history');
    setHistoryLoading(true);
    setHistoryContent(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/sessions/${encodeURIComponent(sessionId)}/history`,
      );
      const data = await res.json();
      setHistoryContent(
        typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      );
    } catch (err) {
      setHistoryContent(err instanceof Error ? err.message : '无法加载会话历史');
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleAddToChannel = async () => {
    if (!selectedAddChannelId) return;
    setBusyKey(`add:${selectedAddChannelId}`);
    setActionError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/channels/${encodeURIComponent(selectedAddChannelId)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, autoReply: false }),
        },
      );
      if (!res.ok) throw new Error(`加入频道失败 (HTTP ${res.status})`);
      onChannelMembersChanged?.(selectedAddChannelId);
      await loadAgent();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '加入频道失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleAutoReply = async (channelId: string, enabled: boolean) => {
    setBusyKey(`autoreply:${channelId}`);
    setActionError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/channels/${encodeURIComponent(channelId)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, autoReply: enabled }),
        },
      );
      if (!res.ok) throw new Error(`切换自动回复失败 (HTTP ${res.status})`);
      onChannelMembersChanged?.(channelId);
      setAgent((prev) =>
        prev
          ? {
              ...prev,
              channels: prev.channels.map((ch) =>
                ch.channelId === channelId ? { ...ch, autoReply: enabled } : ch,
              ),
            }
          : prev,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '切换自动回复失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveFromChannel = async (channelId: string) => {
    setBusyKey(`remove:${channelId}`);
    setActionError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/channels/${encodeURIComponent(channelId)}/members`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId }),
        },
      );
      if (!res.ok) throw new Error(`移出频道失败 (HTTP ${res.status})`);
      onChannelMembersChanged?.(channelId);
      await loadAgent();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '移出频道失败');
    } finally {
      setBusyKey(null);
    }
  };

  const tabItems: TabItem<AgentProfileTab>[] = [
    { value: 'identity', label: 'Identity' },
    {
      value: 'channels',
      label: 'Channels',
      trailing: agent?.channels.length ? <span>{agent.channels.length}</span> : undefined,
    },
    {
      value: 'activity',
      label: 'Activity',
      trailing: agent?.sessions.length ? <span>{agent.sessions.length}</span> : undefined,
    },
    { value: 'schedules', label: 'Schedules' },
    { value: 'settings', label: 'Settings' },
  ];

  const headerTitle =
    view === 'session-history'
      ? historySessionId || 'Session log'
      : agent?.name || 'Agent profile';

  const hasBackdrop = Boolean(agent?.avatarUrl);
  const heroActionVariant = hasBackdrop ? 'glass' : 'subtle';

  return (
    <aside className={styles.panel} aria-label="Agent details">
      <PanelHeader
        icon={
          view !== 'summary' ? (
            <IconButton
              hint="familiar"
              size="sm"
              aria-label="Back"
              icon={<ArrowLeftIcon size={16} />}
              onClick={() => setView('summary')}
            />
          ) : (
            <RobotIcon size={17} />
          )
        }
        title={headerTitle}
        actions={
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <IconButton
              hint="familiar"
              size="sm"
              aria-label="Refresh"
              title="刷新"
              icon={<ArrowsClockwiseIcon size={15} />}
              onClick={() => void loadAgent()}
            />
            <IconButton
              hint="familiar"
              size="sm"
              aria-label="Close agent profile"
              icon={<XIcon size={16} />}
              onClick={handleClosePanel}
            />
          </div>
        }
      />

      {loading && !agent ? (
        <div className={styles.emptyBlock}>加载 Agent 详情中…</div>
      ) : error && !agent ? (
        <div className={styles.emptyBlock}>
          <span>{error}</span>
          <Button variant="outline" size="xs" onClick={() => void loadAgent()}>
            重试
          </Button>
        </div>
      ) : agent ? (
        <div className={styles.detailsScroll}>
          {view === 'session-history' ? (
            <>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span className={styles.monoCode}>{historySessionId}</span>
                {historySessionId && (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => onOpenTerminal(historySessionId)}
                  >
                    <TerminalWindowIcon size={13} />
                    <span>Open Terminal</span>
                  </Button>
                )}
              </div>
              <pre className={styles.logPre}>
                {historyLoading
                  ? 'Loading session history…'
                  : historyContent || 'No log output.'}
              </pre>
            </>
          ) : (
            <>
              {/* Buzz-style Identity Hero Card */}
              <aside
                className={`${hero.hero} ${hero.panelHero} ${styles.identityCard}`}
                data-has-backdrop={hasBackdrop || undefined}
                aria-label={`${agent.name} identity`}
              >
                <ProfileBackdrop src={agent.avatarUrl} />

                <motion.div
                  className={styles.identityPortrait}
                  initial={false}
                  animate={{
                    scale: editingName ? 0.55 : 1,
                    y: editingName ? '-1.8rem' : '0rem',
                  }}
                  transition={identityTransition}
                >
                  <Avatar
                    src={agent.avatarUrl || undefined}
                    alt={agent.name}
                    fallback={agent.name}
                    fallbackSurface="panel"
                    size="fill"
                    shape="squircle"
                  />
                </motion.div>

                <motion.div
                  className={styles.identityName}
                  initial={false}
                  animate={{
                    scale: editingName ? 1.2 : 1,
                    y: editingName ? '-1.8rem' : '0rem',
                  }}
                  transition={identityTransition}
                >
                  <h2
                    className={`${styles.identityHeading} text-body-lg`}
                    style={{ visibility: editingName ? 'hidden' : undefined }}
                  >
                    {agent.name}
                  </h2>
                  {editingName && (
                    <div className={styles.nameEditor}>
                      <Input
                        appearance="heading"
                        ref={nameInput}
                        aria-label="Agent name"
                        placeholder="Name your agent"
                        aria-invalid={Boolean(nameError) || undefined}
                        aria-describedby={nameError ? nameMessageId : undefined}
                        value={draftName}
                        disabled={namePending}
                        onChange={(event) => {
                          setDraftName(event.target.value);
                          if (nameError) setNameError('');
                        }}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing) return;
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void saveName();
                          }
                          if (event.key === 'Escape' && !namePending) {
                            event.preventDefault();
                            event.stopPropagation();
                            finishNameEdit();
                          }
                        }}
                      />
                    </div>
                  )}
                </motion.div>

                {!editingName && (
                  <>
                    <div className={styles.heroSubtitle}>
                      <HarnessIcon cliId={agent.cliId} size={14} />
                      <span>{agent.cliId}</span>
                      <Badge tone={agent.status === 'online' ? 'success' : 'neutral'}>
                        {agent.status === 'online' ? 'Online' : 'Offline'}
                      </Badge>
                      {agent.archived && <Badge tone="neutral">Archived</Badge>}
                    </div>
                    {agent.description && (
                      <p className={styles.heroDescription}>{agent.description}</p>
                    )}
                  </>
                )}

                <div className={hero.actions}>
                  {editingName ? (
                    <motion.div
                      className={styles.nameActions}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{
                        duration:
                          reducedMotion ||
                          document.documentElement.hasAttribute('data-keyboard-navigation')
                            ? 0
                            : 0.15,
                      }}
                    >
                      <Button
                        size="sm"
                        shape="control"
                        disabled={namePending}
                        onClick={finishNameEdit}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        shape="control"
                        variant="prominent"
                        loading={namePending}
                        onClick={() => void saveName()}
                      >
                        Save
                      </Button>
                    </motion.div>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant={heroActionVariant}
                        onClick={() => onOpenDm(agent.id)}
                      >
                        <ChatCircleIcon size={16} aria-hidden="true" />
                        <span>Message</span>
                      </Button>
                      {primarySession && (
                        <Button
                          size="sm"
                          variant={heroActionVariant}
                          title={`接管 ${
                            primarySession.channelName
                              ? `#${primarySession.channelName}`
                              : primarySession.title || primarySession.sessionId
                          }`}
                          onClick={() =>
                            onOpenTerminal(primarySession.sessionId, {
                              agentId: agent.id,
                              channelId: primarySession.channelId,
                            })
                          }
                        >
                          <TerminalWindowIcon size={16} aria-hidden="true" />
                          <span>Terminal</span>
                        </Button>
                      )}
                      <MenuRoot>
                        <MenuTrigger
                          render={
                            <IconButton
                              ref={identityMenu}
                              aria-label="Agent profile actions"
                              variant={heroActionVariant}
                              size="sm"
                              icon={<DotsThreeIcon size={16} aria-hidden="true" />}
                            />
                          }
                        />
                        <MenuPopup
                          align="end"
                          finalFocus={() =>
                            nameInput.current ?? identityMenu.current ?? false
                          }
                        >
                          <MenuItem onClick={() => setAvatarOpen(true)}>
                            Change avatar
                          </MenuItem>
                          <MenuItem onClick={startNameEdit}>Change name</MenuItem>
                          {primarySession && (
                            <>
                              <MenuSeparator />
                              <MenuItem
                                disabled={busyKey === `${primarySession.sessionId}:restart`}
                                onClick={() =>
                                  void handleSessionAction(
                                    primarySession.sessionId,
                                    'restart',
                                  )
                                }
                              >
                                Restart session
                              </MenuItem>
                              {sessionLifecycleState(primarySession) === 'closed' ? (
                                <MenuItem
                                  disabled={busyKey === `${primarySession.sessionId}:resume`}
                                  onClick={() =>
                                    void handleSessionAction(
                                      primarySession.sessionId,
                                      'resume',
                                    )
                                  }
                                >
                                  Resume session
                                </MenuItem>
                              ) : (
                                <MenuItem
                                  disabled={busyKey === `${primarySession.sessionId}:close`}
                                  onClick={() =>
                                    void handleSessionAction(
                                      primarySession.sessionId,
                                      'close',
                                    )
                                  }
                                >
                                  Stop session
                                </MenuItem>
                              )}
                            </>
                          )}
                        </MenuPopup>
                      </MenuRoot>
                    </>
                  )}
                </div>

                {editingName && nameError && (
                  <p
                    id={nameMessageId}
                    role="alert"
                    className="m-0 text-body-sm text-danger"
                  >
                    {nameError}
                  </p>
                )}
              </aside>

              {/* Buzz-style Panel Tabs */}
              <section
                className={styles.work}
                aria-label={`${agent.name} settings`}
              >
                <Tabs
                  variant="panel"
                  label={`${agent.name} sections`}
                  value={tab}
                  items={tabItems}
                  onValueChange={handleTabChange}
                />

                {actionError && (
                  <div
                    role="alert"
                    className={styles.alertBox}
                    style={{ marginTop: 'var(--space-3)' }}
                  >
                    {actionError}
                  </div>
                )}

                {/* IDENTITY TAB (matches Buzz AgentInstructions + Profile details) */}
                {tab === 'identity' && (
                  <div className={styles.tabPanel}>
                    <div className={styles.sectionBlock}>
                      <Field
                        label="Description"
                        optional
                        description="Short summary shown on the agent card and profile header."
                      >
                        <Input
                          value={draftDescription}
                          disabled={saving}
                          placeholder="What does this agent help with?"
                          onChange={(event) =>
                            setDraftDescription(event.target.value.slice(0, 280))
                          }
                        />
                      </Field>
                    </div>

                    <div className={styles.sectionBlock}>
                      <Field
                        label="Instructions"
                        optional
                        description="System instructions guiding this agent's behavior."
                      >
                        <Textarea
                          appearance="outlined"
                          rows={8}
                          value={draftInstructions}
                          disabled={saving}
                          placeholder="Help me plan my week and prioritize tasks."
                          onChange={(event) =>
                            setDraftInstructions(event.target.value)
                          }
                        />
                      </Field>
                    </div>

                    <div className={styles.sectionBlock}>
                      <InlineHeader title="Runtime" level={4} />
                      <SettingsGroup>
                        <PreferenceRow
                          icon={<HarnessIcon cliId={agent.cliId} size={16} />}
                          title="Runtime / CLI"
                          subtitle={agent.cliId}
                          trailing={
                            <Badge
                              tone={agent.status === 'online' ? 'success' : 'neutral'}
                            >
                              {agent.status === 'online' ? 'Online' : 'Offline'}
                            </Badge>
                          }
                        />
                        <PreferenceRow
                          icon={<FolderSimpleIcon size={16} />}
                          title="Working directory"
                          subtitle={
                            <code className={styles.monoCode}>
                              {agent.workingDir || '—'}
                            </code>
                          }
                        />
                      </SettingsGroup>
                    </div>

                    <div className={styles.sectionBlock}>
                      <InlineHeader title="Latest activity" level={4} />
                      {agent.recentMessages.length > 0 || primarySession ? (
                        <button
                          type="button"
                          className={styles.activityCard}
                          onClick={() => {
                            if (primarySession) {
                              void handleOpenHistory(primarySession.sessionId);
                            } else if (agent.recentMessages[0]) {
                              onOpenChannel(agent.recentMessages[0].channelId);
                            }
                          }}
                        >
                          <span className={styles.activityPill}>
                            {agent.recentMessages[0]
                              ? formatRelativeTime(agent.recentMessages[0].createdAt)
                              : primarySession
                                ? sessionLifecycleState(primarySession)
                                : 'Idle'}
                          </span>
                          {agent.recentMessages.length > 0 ? (
                            agent.recentMessages.slice(0, 2).map((msg) => (
                              <div key={msg.id} className={styles.activityItem}>
                                <span className={styles.activityItemMeta}>
                                  #{msg.channelName}
                                </span>
                                <span className={styles.activityItemText}>
                                  {msg.content}
                                </span>
                              </div>
                            ))
                          ) : (
                            <div className={styles.activityItem}>
                              <span className={styles.activityItemMeta}>
                                Session {primarySession?.sessionId}
                              </span>
                              <span className={styles.activityItemText}>
                                点击查看 Botmux 会话运行日志与输出历史。
                              </span>
                            </div>
                          )}
                          <div className={styles.activityFade}>
                            <span className={styles.activityLabel}>
                              {primarySession ? 'View session log' : 'Open channel'}
                            </span>
                          </div>
                        </button>
                      ) : (
                        <SettingsGroup>
                          <PreferenceRow
                            icon={<WrenchIcon size={16} />}
                            title="Activity log"
                            subtitle="暂无运行记录"
                          />
                        </SettingsGroup>
                      )}
                    </div>
                  </div>
                )}

                {/* CHANNELS TAB */}
                {tab === 'channels' && (
                  <div className={styles.tabPanel}>
                    <div className={styles.sectionBlock}>
                      <InlineHeader title="Channels" level={4} />
                      <SettingsGroup>
                        {unjoinedChannels.length > 0 && (
                          <div className={styles.addChannelBar}>
                            <UsersPlusIcon size={16} />
                            <select
                              className={styles.nativeSelect}
                              value={selectedAddChannelId}
                              onChange={(e) => setSelectedAddChannelId(e.target.value)}
                              aria-label="Choose channel to add agent"
                            >
                              {unjoinedChannels.map((ch) => (
                                <option key={ch.id} value={ch.id}>
                                  #{ch.name}
                                </option>
                              ))}
                            </select>
                            <Button
                              variant="outline"
                              size="xs"
                              loading={busyKey === `add:${selectedAddChannelId}`}
                              onClick={() => void handleAddToChannel()}
                            >
                              <PlusIcon size={13} />
                              <span>Add</span>
                            </Button>
                          </div>
                        )}

                        {agent.channels.length === 0 ? (
                          <div className={styles.emptyBlock}>
                            <HashIcon size={18} />
                            <span>尚未加入任何频道</span>
                            <span>
                              在上方选择频道加入，或在群聊中直接 @{agent.name}
                            </span>
                          </div>
                        ) : (
                          agent.channels.map((ch) => (
                            <PreferenceRow
                              key={ch.channelId}
                              icon={<HashIcon size={15} />}
                              title={
                                <button
                                  type="button"
                                  className={styles.channelLink}
                                  onClick={() => onOpenChannel(ch.channelId)}
                                >
                                  <span>{ch.name}</span>
                                  <ArrowUpRightIcon size={13} />
                                </button>
                              }
                              subtitle={ch.topic || undefined}
                              trailing={
                                <div className={styles.rowTrailing}>
                                  <Switch
                                    label="自动响应"
                                    checked={ch.autoReply}
                                    disabled={busyKey === `autoreply:${ch.channelId}`}
                                    onCheckedChange={(checked) =>
                                      void handleToggleAutoReply(ch.channelId, checked)
                                    }
                                  />
                                  <IconButton
                                    hint="familiar"
                                    size="xs"
                                    aria-label={`Remove from #${ch.name}`}
                                    title="移出频道"
                                    icon={<TrashIcon size={14} />}
                                    disabled={busyKey === `remove:${ch.channelId}`}
                                    onClick={() =>
                                      void handleRemoveFromChannel(ch.channelId)
                                    }
                                  />
                                </div>
                              }
                            />
                          ))
                        )}
                      </SettingsGroup>
                    </div>
                  </div>
                )}

                {/* ACTIVITY / RUNTIME TAB */}
                {tab === 'activity' && (
                  <div className={styles.tabPanel}>
                    <div className={styles.sectionBlock}>
                      <InlineHeader title="Runtime status" level={4} />
                      <SettingsGroup>
                        <PreferenceRow
                          title="Status"
                          subtitle={
                            agent.status === 'online'
                              ? 'Connected to local Botmux daemon'
                              : 'Offline'
                          }
                          trailing={
                            <Badge
                              tone={agent.status === 'online' ? 'success' : 'neutral'}
                            >
                              {agent.status === 'online' ? 'Online' : 'Offline'}
                            </Badge>
                          }
                        />
                        <PreferenceRow
                          title="Pending approvals"
                          subtitle={`${agent.pendingAsks.length} waiting`}
                        />
                        {primarySession && (
                          <PreferenceRow
                            title="Harness / Session log"
                            subtitle={
                              <code className={styles.monoCode}>
                                {primarySession.sessionId}
                              </code>
                            }
                            trailing={
                              <Button
                                size="compact"
                                variant="outline"
                                onClick={() =>
                                  void handleOpenHistory(primarySession.sessionId)
                                }
                              >
                                View
                              </Button>
                            }
                          />
                        )}
                      </SettingsGroup>
                    </div>

                    <div className={styles.sectionBlock}>
                      <InlineHeader
                        title={`Botmux sessions (${agent.sessions.length})`}
                        level={4}
                      />
                      <SettingsGroup>
                        {sortedSessions.length === 0 ? (
                          <div className={styles.emptyBlock}>
                            <TerminalWindowIcon size={18} />
                            <span>暂无关联的 Botmux Session</span>
                          </div>
                        ) : (
                          sortedSessions.map((s) => {
                            const st = sessionLifecycleState(s);
                            const isCurrentChannel = Boolean(
                              activeChannelId && s.channelId === activeChannelId,
                            );
                            return (
                              <div key={s.sessionId} className={styles.sessionItem}>
                                <div className={styles.sessionHeader}>
                                  <div style={{ minWidth: 0 }}>
                                    <div className={styles.sessionTitle}>
                                      {s.channelName
                                        ? `#${s.channelName}`
                                        : s.title || s.sessionId}
                                      {isCurrentChannel ? ' · 当前频道' : ''}
                                    </div>
                                    <div className={styles.monoCode}>{s.sessionId}</div>
                                  </div>
                                  <Badge
                                    tone={
                                      st === 'running' || st === 'idle'
                                        ? 'success'
                                        : 'neutral'
                                    }
                                  >
                                    {st}
                                  </Badge>
                                </div>
                                <div className={styles.sessionActions}>
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    onClick={() =>
                                      onOpenTerminal(s.sessionId, {
                                        agentId: agent.id,
                                        channelId: s.channelId,
                                      })
                                    }
                                  >
                                    <TerminalWindowIcon size={12} />
                                    <span>Terminal</span>
                                  </Button>
                                  <Button
                                    variant="quiet"
                                    size="xs"
                                    onClick={() => void handleOpenHistory(s.sessionId)}
                                  >
                                    <ClockIcon size={12} />
                                    <span>History</span>
                                  </Button>
                                  <Button
                                    variant="quiet"
                                    size="xs"
                                    loading={busyKey === `${s.sessionId}:restart`}
                                    onClick={() =>
                                      void handleSessionAction(s.sessionId, 'restart')
                                    }
                                  >
                                    Restart
                                  </Button>
                                  {st === 'closed' ? (
                                    <Button
                                      variant="quiet"
                                      size="xs"
                                      loading={busyKey === `${s.sessionId}:resume`}
                                      onClick={() =>
                                        void handleSessionAction(s.sessionId, 'resume')
                                      }
                                    >
                                      Resume
                                    </Button>
                                  ) : (
                                    <Button
                                      variant="quiet"
                                      size="xs"
                                      loading={busyKey === `${s.sessionId}:close`}
                                      onClick={() =>
                                        void handleSessionAction(s.sessionId, 'close')
                                      }
                                    >
                                      Close
                                    </Button>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </SettingsGroup>
                    </div>
                  </div>
                )}

                {/* SETTINGS TAB (matches Buzz AgentDetails settingsContent) */}
                {/* SCHEDULES TAB (Buzz Attention / Timers UX) */}
                {tab === 'schedules' && (
                  <div className={styles.tabPanel}>
                    <AgentSchedulesTab
                      agentId={agent.id}
                      agentName={agent.name}
                      channels={agent.channels
                        .filter((c) => c.kind === 'channel')
                        .map((c) => ({ id: c.channelId, name: c.name }))}
                      apiBaseUrl={serverHttp}
                      apiFetch={apiFetch}
                      refreshSignal={scheduleRefreshSignal}
                      onSelectChannel={onOpenChannel}
                      onOpenMessage={onOpenMessage}
                    />
                  </div>
                )}

                {tab === 'settings' && (
                  <div className={styles.tabPanel}>
                    <div className={styles.sectionBlock}>
                      <InlineHeader title="Agent details" level={4} />
                      <SettingsGroup>
                        <PreferenceRow
                          title="Agent ID"
                          subtitle={
                            <code className={styles.monoCode} title={agent.id}>
                              {agent.id}
                            </code>
                          }
                          trailing={
                            <IconButton
                              aria-label={copiedId ? 'Copied' : 'Copy agent ID'}
                              title={copiedId ? 'Copied' : 'Copy agent ID'}
                              size="sm"
                              icon={<CopyIcon size={16} aria-hidden="true" />}
                              onClick={() => {
                                setCopyError('');
                                void Promise.resolve()
                                  .then(() => writeClipboardText(agent.id))
                                  .then(() => setCopiedId(true))
                                  .catch(() =>
                                    setCopyError('Could not copy the agent ID. Try again.'),
                                  );
                              }}
                            />
                          }
                        />
                        <PreferenceRow
                          title={agent.archived ? 'Unarchive agent' : 'Archive agent'}
                          subtitle={
                            agent.archived
                              ? 'Archived — hidden from the default list. Unarchive to restore.'
                              : 'Hides this agent from the default sidebar list without deleting its sessions.'
                          }
                          trailing={
                            <Button
                              size="compact"
                              variant={agent.archived ? 'outline' : 'destructive'}
                              disabled={saving}
                              onClick={() => {
                                if (agent.archived) {
                                  void handlePatchAgent({ archived: false });
                                } else {
                                  setArchiveConfirmOpen(true);
                                }
                              }}
                            >
                              {agent.archived ? 'Unarchive' : 'Archive'}
                            </Button>
                          }
                        />
                      </SettingsGroup>
                      {copyError && (
                        <p role="alert" className="mt-2 text-body-sm text-danger">
                          {copyError}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </section>

              {/* Sticky Save Footer matching Buzz AgentSaveButton */}
              {tab === 'identity' && identityDirty && (
                <div className={styles.saveFooter}>
                  <div className={styles.saveFooterInner}>
                    <Button
                      size="sm"
                      variant="subtle"
                      disabled={saving}
                      onClick={discardIdentityDrafts}
                    >
                      Discard
                    </Button>
                    <Button
                      size="sm"
                      variant="prominent"
                      loading={saving}
                      onClick={() => void handleSaveIdentityDrafts()}
                    >
                      Save changes
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      ) : null}

      {agent && (
        <AgentAvatarDialog
          open={avatarOpen}
          agent={agent}
          saving={saving}
          serverHttp={serverHttp}
          onUploadFile={onUploadFile}
          onOpenChange={setAvatarOpen}
          onSave={(avatarUrl) => handlePatchAgent({ avatarUrl })}
        />
      )}

      {pendingLeave && (
        <AlertDialog
          title="Discard unsaved changes?"
          description={pendingLeave.description}
          onClose={() => setPendingLeave(null)}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                variant="subtle"
                size="sm"
                onClick={() => setPendingLeave(null)}
              >
                Keep editing
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  const next = pendingLeave.proceed;
                  setPendingLeave(null);
                  next();
                }}
              >
                Discard changes
              </Button>
            </div>
          }
        />
      )}

      {archiveConfirmOpen && (
        <AlertDialog
          title="Archive this agent?"
          description="归档后该 Agent 会从侧边栏常规列表折叠，不会删除 Botmux 会话，你随时可以取消归档。"
          pending={saving}
          onClose={() => setArchiveConfirmOpen(false)}
          actions={
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Button
                variant="quiet"
                size="sm"
                disabled={saving}
                onClick={() => setArchiveConfirmOpen(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={saving}
                onClick={() => {
                  void handlePatchAgent({ archived: true }).then(() => {
                    setArchiveConfirmOpen(false);
                  });
                }}
              >
                Archive
              </Button>
            </div>
          }
        />
      )}
    </aside>
  );
}
