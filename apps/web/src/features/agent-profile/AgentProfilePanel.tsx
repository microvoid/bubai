import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '../auth/auth-client';
import {
  getChannelDisplayName,
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import type { AgentProgressSnapshot } from '@bubai/chat-client';
import { AgentSchedulesTab } from '../schedules/AgentSchedulesTab';
import {
  QuotaErrorBanner,
  parseQuotaErrorResponse,
  type QuotaErrorState,
} from '../auth/QuotaErrorBanner';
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
import { Select, type SelectGroup } from '../../design-system/ui/Select';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { Tabs, type TabItem } from '../../design-system/ui/Tabs';
import { Textarea } from '../../design-system/ui/Textarea';
import {
  ArchiveIcon,
  ArchiveOffIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ArrowsClockwiseIcon,
  AtIcon,
  ChatCircleIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  GlobeIcon,
  RobotIcon,
  TerminalWindowIcon,
  WrenchIcon,
  XIcon,
} from '../../design-system/icons/index';
import { writeClipboardText } from '../../shared/clipboard';
import { DotPattern } from '../../design-system/magic';
import { fetchAgentCapabilities } from '../workshop/workshop-api';
import type { AgentCapabilitiesResponse } from '../workshop/types';
import { AgentAvatarDialog } from './AgentAvatarDialog';
import {
  AgentChannelsTab,
  ChannelPolicySubView,
  SmartDecisionsSubView,
} from './AgentChannelsPolicyTab';
import { HarnessIcon } from './HarnessIcon';
import { AgentRuntimeRows } from './AgentRuntimeRows';
import styles from './AgentProfilePanel.module.css';
import type {
  AcceptUserPolicy,
  AgentChannelItem,
  AgentDetail,
  AgentProfileTab,
  AgentProfileView,
  AgentReplyPoliciesResponse,
  AgentRuntimePatch,
  AgentSessionItem,
  AgentUpdateInput,
  TriggerMode,
} from './types';

interface ChannelSummary {
  id: string;
  name: string;
  topic: string;
  kind?: 'channel' | 'dm';
  autoTitleStatus?: ChannelAutoTitleStatus;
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

function buildFallbackPolicies(
  agentId: string,
  channels: readonly AgentChannelItem[],
): AgentReplyPoliciesResponse {
  return {
    agentId,
    ownerUserId: null,
    defaults: {
      defaultTriggerMode: 'mention',
      defaultSmartGuide: null,
      defaultAcceptUsers: null,
    },
    channels: channels.map((ch) => {
      const triggerMode: TriggerMode =
        ch.kind === 'dm' ? 'always' : ch.autoReply ? 'always' : 'mention';
      return {
        channelId: ch.channelId,
        channelName: ch.name,
        channelKind: ch.kind,
        override: {
          triggerMode: ch.autoReply ? 'always' : null,
          smartGuide: null,
          acceptUsers: null,
          autoReply: ch.autoReply,
        },
        effective: {
          triggerMode,
          smartGuide: null,
          acceptUsers: { mode: 'all' },
          source: {
            triggerMode:
              ch.kind === 'dm'
                ? 'channel_kind_default'
                : ch.autoReply
                  ? 'legacy_auto_reply'
                  : 'channel_kind_default',
            smartGuide: 'none',
            acceptUsers: 'default',
          },
        },
      };
    }),
    recentGateDecisions: [],
  };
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
  onOpenWorkshop,
  scheduleRefreshSignal,
  scheduleProgressById,
  presenceRefreshSignal,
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
  onOpenWorkshop?: (target: {
    installationId?: string | null;
    pluginId?: string | null;
    botId?: string | null;
  }) => void;
  onOpenTerminal: (
    sessionId: string,
    context?: { agentId?: string; channelId?: string },
  ) => void;
  onUploadFile?: (file: File) => Promise<{ url?: string } | null>;
  onAgentUpdated?: (updated: AgentDetail) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onChannelMembersChanged?: (channelId: string) => void;
  scheduleRefreshSignal?: number;
  scheduleProgressById?: Record<string, AgentProgressSnapshot>;
  presenceRefreshSignal?: number;
}) {
  const { t } = useTranslation(['chat', 'agents']);
  const channelsById = useMemo(
    () => new Map(allChannels.map((c) => [c.id, c])),
    [allChannels],
  );
  const formatChannelTitleById = useCallback(
    (channelId?: string, fallbackName?: string) => {
      const known = channelId ? channelsById.get(channelId) : undefined;
      if (known) return getChannelDisplayTitle(known, t);
      return fallbackName ? `#${fallbackName}` : '';
    },
    [channelsById, t],
  );
  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<QuotaErrorState | null>(null);
  const [tab, setTab] = useState<AgentProfileTab>('overview');
  const [view, setView] = useState<AgentProfileView>('summary');
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Reply Policies state (shared between Channels tab & sub-views)
  const [policyData, setPolicyData] = useState<AgentReplyPoliciesResponse | null>(null);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policySavedNotice, setPolicySavedNotice] = useState<string | null>(null);
  const [focusedPolicyChannelId, setFocusedPolicyChannelId] = useState<string | null>(null);
  const [pendingAlwaysConfirm, setPendingAlwaysConfirm] = useState<{
    message: string;
  } | null>(null);

  // Overview drafts (Description + Instructions)
  const [draftDescription, setDraftDescription] = useState('');
  const [draftInstructions, setDraftInstructions] = useState('');
  const [pendingLeave, setPendingLeave] = useState<{
    description: string;
    proceed: () => void;
  } | null>(null);

  // Inline name editing
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [namePending, setNamePending] = useState(false);
  const [nameError, setNameError] = useState('');
  const nameInput = useRef<HTMLInputElement>(null);
  const identityMenu = useRef<HTMLButtonElement>(null);
  const nameMessageId = useId();

  // Copy feedback
  const [copyToast, setCopyToast] = useState<string | null>(null);

  // Activity tab channel filter
  const [activityChannelFilter, setActivityChannelFilter] = useState<string>('all');

  // Focused session history state
  const [historySessionId, setHistorySessionId] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyContent, setHistoryContent] = useState<string | null>(null);

  // Bot capabilities (e.g. bub.static-serve)
  const [capabilitiesData, setCapabilitiesData] = useState<AgentCapabilitiesResponse | null>(null);

  const requestSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const silentAbortRef = useRef<AbortController | null>(null);
  const identityDirtyRef = useRef(false);
  const lastPresenceSignalRef = useRef<number | undefined>(presenceRefreshSignal);

  useEffect(() => {
    if (!copyToast) return;
    const timer = setTimeout(() => setCopyToast(null), 1800);
    return () => clearTimeout(timer);
  }, [copyToast]);

  useEffect(() => {
    if (!policySavedNotice) return;
    const timer = setTimeout(() => setPolicySavedNotice(null), 1800);
    return () => clearTimeout(timer);
  }, [policySavedNotice]);

  const handleCopyText = useCallback((text: string, label: string) => {
    setActionError(null);
    void Promise.resolve()
      .then(() => writeClipboardText(text))
      .then(() => setCopyToast(`Copied ${label}`))
      .catch(() => setActionError(`Could not copy ${label}. Try again.`));
  }, []);

  const loadPolicies = useCallback(
    async (fallbackChannels: readonly AgentChannelItem[] = []) => {
      setPolicyLoading(true);
      setPolicyError(null);
      try {
        const res = await apiFetch(
          `${serverHttp}/api/agents/${encodeURIComponent(agentId)}/reply-policies?userId=${encodeURIComponent(currentUserId)}`,
        );
        if (!res.ok) {
          if (res.status === 404) {
            setPolicyData(buildFallbackPolicies(agentId, fallbackChannels));
            return;
          }
          throw new Error(`Failed to load reply policies (HTTP ${res.status})`);
        }
        const data = (await res.json()) as AgentReplyPoliciesResponse;
        setPolicyData(data);
      } catch (err) {
        setPolicyData(buildFallbackPolicies(agentId, fallbackChannels));
        setPolicyError(
          err instanceof Error ? err.message : 'Failed to load reply policies',
        );
      } finally {
        setPolicyLoading(false);
      }
    },
    [agentId, currentUserId, serverHttp],
  );

  const loadAgent = useCallback(
    async (clearPrevious = false) => {
      activeAbortRef.current?.abort();
      silentAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (clearPrevious) {
        setAgent(null);
        setPolicyData(null);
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
        void loadPolicies(data.agent.channels);
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setAgent(null);
        setError(err instanceof Error ? err.message : 'Failed to load agent');
      } finally {
        if (seq === requestSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [agentId, currentUserId, loadPolicies, serverHttp],
  );

  const refreshAgentSilently = useCallback(async () => {
    silentAbortRef.current?.abort();
    const controller = new AbortController();
    silentAbortRef.current = controller;

    try {
      const res = await apiFetch(
        `${serverHttp}/api/agents/${encodeURIComponent(agentId)}?userId=${encodeURIComponent(currentUserId)}`,
        { signal: controller.signal },
      );
      if (!res.ok) return;
      const data = (await res.json()) as { agent?: AgentDetail };
      if (!data.agent || data.agent.id !== agentId || controller.signal.aborted) {
        return;
      }
      setAgent(data.agent);
      if (!identityDirtyRef.current) {
        setDraftDescription(data.agent.description);
        setDraftInstructions(data.agent.systemPrompt);
      }
    } catch {
      // Silent background refresh must not clear current agent or surface errors.
    } finally {
      if (silentAbortRef.current === controller) {
        silentAbortRef.current = null;
      }
    }
  }, [agentId, currentUserId, serverHttp]);

  useEffect(() => {
    setView('summary');
    setTab('overview');
    setHistorySessionId(null);
    setHistoryContent(null);
    setFocusedPolicyChannelId(null);
    setPendingAlwaysConfirm(null);
    setEditingName(false);
    setNameError('');
    setActivityChannelFilter('all');
    setCapabilitiesData(null);
    void loadAgent(true);
    const capController = new AbortController();
    void fetchAgentCapabilities(serverHttp, agentId, capController.signal)
      .then((data) => {
        if (!capController.signal.aborted) setCapabilitiesData(data);
      })
      .catch(() => {
        // Optional capability summary; degrade gracefully to "Not enabled".
      });
    return () => {
      capController.abort();
      activeAbortRef.current?.abort();
      silentAbortRef.current?.abort();
    };
  }, [agentId, loadAgent, serverHttp]);

  useEffect(() => {
    if (
      !presenceRefreshSignal ||
      presenceRefreshSignal === lastPresenceSignalRef.current
    ) {
      lastPresenceSignalRef.current = presenceRefreshSignal;
      return;
    }
    lastPresenceSignalRef.current = presenceRefreshSignal;
    const timer = setTimeout(() => {
      void refreshAgentSilently();
      void fetchAgentCapabilities(serverHttp, agentId)
        .then((data) => setCapabilitiesData(data))
        .catch(() => undefined);
    }, 150);
    return () => {
      clearTimeout(timer);
    };
  }, [agentId, presenceRefreshSignal, refreshAgentSilently, serverHttp]);

  useEffect(() => {
    if (!editingName) return;
    const frame = requestAnimationFrame(() => {
      const input = nameInput.current;
      if (!input || document.activeElement === input) return;
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [editingName]);

  const identityDirty = Boolean(
    agent &&
      (draftDescription !== agent.description ||
        draftInstructions !== agent.systemPrompt),
  );
  identityDirtyRef.current = identityDirty;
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

  const handlePatchAgent = async (input: AgentUpdateInput) => {
    if (!agent || agent.id !== agentId) return;
    setSaving(true);
    setActionError(null);
    setQuotaError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/agents/${encodeURIComponent(agent.id)}?userId=${encodeURIComponent(currentUserId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
      if (!res.ok) {
        const parsedErr = await parseQuotaErrorResponse(res, `Save failed (HTTP ${res.status})`);
        if (parsedErr.isQuota) {
          setQuotaError({ message: parsedErr.message, resource: parsedErr.resource });
          return;
        }
        throw new Error(parsedErr.message);
      }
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

  const handleSaveIdentityDrafts = async () => {
    if (!agent || !identityDirty || saving) return;
    try {
      await handlePatchAgent({
        description: draftDescription.trim().slice(0, 280) || null,
        systemPrompt: draftInstructions,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Save failed');
    }
  };

  const handlePatchRuntime = async (patch: AgentRuntimePatch) => {
    if (!agent || agent.id !== agentId) return;
    const res = await apiFetch(
      `${serverHttp}/api/agents/${encodeURIComponent(agent.id)}/runtime?userId=${encodeURIComponent(currentUserId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    );
    if (!res.ok) {
      let detail = `Runtime update failed (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as { message?: string | string[]; error?: string };
        if (typeof errBody.message === 'string' && errBody.message.trim()) {
          detail = errBody.message.trim();
        } else if (Array.isArray(errBody.message) && errBody.message.length > 0) {
          detail = errBody.message.join('; ');
        } else if (typeof errBody.error === 'string' && errBody.error.trim()) {
          detail = errBody.error.trim();
        }
      } catch {
        // fallback to status message
      }
      throw new Error(detail);
    }
    const data = (await res.json()) as { agent?: AgentDetail };
    if (data.agent && data.agent.id === agentId) {
      setAgent(data.agent);
      onAgentUpdated?.(data.agent);
    }
  };

  const handlePatchDefaults = async (patch: {
    defaultTriggerMode?: TriggerMode;
    defaultSmartGuide?: string | null;
    defaultAcceptUsers?: AcceptUserPolicy;
  }) => {
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/agents/${encodeURIComponent(agentId)}/reply-policies?userId=${encodeURIComponent(currentUserId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          message?: string;
          error?: string;
        };
        throw new Error(body.message || body.error || `Save failed (HTTP ${res.status})`);
      }
      const updated = (await res.json()) as AgentReplyPoliciesResponse;
      setPolicyData(updated);
      setPolicySavedNotice('Saved');
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : 'Failed to save default policy');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handlePatchChannelPolicy = async (
    channelId: string,
    patch: Record<string, unknown>,
    confirmed = false,
  ) => {
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      const res = await apiFetch(
        `${serverHttp}/api/agents/${encodeURIComponent(agentId)}/channels/${encodeURIComponent(channelId)}/reply-policy?userId=${encodeURIComponent(currentUserId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...patch, ...(confirmed ? { confirmed: true } : {}) }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        requiresConfirmation?: boolean;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.message || data.error || `Save failed (HTTP ${res.status})`);
      }
      if (data.requiresConfirmation) {
        setPendingAlwaysConfirm({
          message:
            data.message ||
            'This channel has many members. Enabling Always mode may cause frequent replies.',
        });
        return;
      }
      setPendingAlwaysConfirm(null);
      await loadPolicies(agent?.channels ?? []);
      setPolicySavedNotice('Saved');
      onChannelMembersChanged?.(channelId);
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : 'Failed to update channel policy');
    } finally {
      setSavingPolicy(false);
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
      if (!res.ok) throw new Error(`Action ${op} failed (HTTP ${res.status})`);
      await loadAgent();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `Action ${op} failed`);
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
      setHistoryContent(
        err instanceof Error ? err.message : 'Unable to load session history',
      );
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleAddToChannelById = async (channelId: string) => {
    setPolicyError(null);
    const res = await apiFetch(
      `${serverHttp}/api/channels/${encodeURIComponent(channelId)}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId, autoReply: false }),
      },
    );
    if (!res.ok) throw new Error(`Failed to add channel (HTTP ${res.status})`);
    onChannelMembersChanged?.(channelId);
    await loadAgent();
  };

  const handleRemoveFromChannel = async (channelId: string) => {
    setPolicyError(null);
    const res = await apiFetch(
      `${serverHttp}/api/channels/${encodeURIComponent(channelId)}/members`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId }),
      },
    );
    if (!res.ok) throw new Error(`Failed to remove from channel (HTTP ${res.status})`);
    onChannelMembersChanged?.(channelId);
    setView('summary');
    setFocusedPolicyChannelId(null);
    await loadAgent();
  };

  const focusedPolicyChannel = useMemo(
    () =>
      policyData?.channels.find((c) => c.channelId === focusedPolicyChannelId) ??
      null,
    [policyData, focusedPolicyChannelId],
  );

  const channelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of allChannels) {
      map.set(c.id, getChannelDisplayName(c, t));
    }
    for (const c of policyData?.channels ?? []) {
      if (!map.has(c.channelId)) map.set(c.channelId, c.channelName);
    }
    return map;
  }, [policyData?.channels, allChannels, t]);

  const activityBadgeCount =
    (agent?.sessions.length ?? 0) + (agent?.pendingAsks.length ?? 0);

  const tabItems: TabItem<AgentProfileTab>[] = [
    { value: 'overview', label: t('agents:profile.tabs.overview', 'Overview') },
    {
      value: 'channels',
      label: t('agents:profile.tabs.channels', 'Channels'),
      trailing: agent?.channels.length ? <span>{agent.channels.length}</span> : undefined,
    },
    { value: 'schedules', label: t('agents:profile.tabs.schedules', 'Schedules') },
    {
      value: 'activity',
      label: t('agents:profile.tabs.activity', 'Activity'),
      trailing: activityBadgeCount > 0 ? <span>{activityBadgeCount}</span> : undefined,
    },
  ];

  const recentMessageChannels = useMemo(() => {
    if (!agent) return [];
    const seen = new Map<string, string>();
    for (const msg of agent.recentMessages) {
      if (!seen.has(msg.channelId)) {
        seen.set(msg.channelId, msg.channelName);
      }
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
  }, [agent]);

  const activityFilterGroups: readonly SelectGroup[] = useMemo(
    () => [
      {
        label: 'Filter by channel',
        options: [
          { value: 'all', label: 'All channels' },
          ...recentMessageChannels.map((ch) => ({
            value: ch.id,
            label: formatChannelTitleById(ch.id, ch.name),
          })),
        ],
      },
    ],
    [recentMessageChannels, formatChannelTitleById],
  );

  const filteredRecentMessages = useMemo(() => {
    if (!agent) return [];
    if (activityChannelFilter === 'all') return agent.recentMessages;
    return agent.recentMessages.filter((m) => m.channelId === activityChannelFilter);
  }, [agent, activityChannelFilter]);

  const focusedPolicyChannelTitle = focusedPolicyChannel
    ? formatChannelTitleById(focusedPolicyChannel.channelId, focusedPolicyChannel.channelName)
    : '';

  const headerTitle =
    view === 'session-history'
      ? historySessionId || 'Session log'
      : view === 'channel-policy'
        ? focusedPolicyChannel
          ? focusedPolicyChannelTitle
          : 'Channel policy'
        : view === 'smart-decisions'
          ? 'Smart decisions'
          : 'Agent';

  const canEditPolicy =
    !policyData?.ownerUserId || policyData.ownerUserId === currentUserId;

  return (
    <aside
      className={styles.panel}
      data-agent-profile-panel=""
      aria-label={t('agents:profile.detailsAria', 'Agent details')}
    >
      <PanelHeader
        icon={
          view !== 'summary' ? (
            <IconButton
              hint="familiar"
              size="sm"
              aria-label={t('agents:profile.back', 'Back')}
              icon={<ArrowLeftIcon size={16} />}
              onClick={() => {
                setView('summary');
                setPendingAlwaysConfirm(null);
              }}
            />
          ) : (
            <RobotIcon size={16} />
          )
        }
        title={
          view === 'summary' ? (
            <span className="text-label text-primary">
              {t('agents:profile.headerAgent', 'Agent')}
            </span>
          ) : (
            headerTitle
          )
        }
        actions={
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {view === 'channel-policy' && focusedPolicyChannel && (
              <IconButton
                hint="familiar"
                size="sm"
                aria-label={`Open ${focusedPolicyChannelTitle}`}
                title={`Open ${focusedPolicyChannelTitle}`}
                icon={<ArrowUpRightIcon size={15} />}
                onClick={() => onOpenChannel(focusedPolicyChannel.channelId)}
              />
            )}
            {view === 'summary' && (
              <IconButton
                hint="familiar"
                size="sm"
                aria-label={t('agents:profile.refresh', 'Refresh')}
                title={t('agents:profile.refresh', 'Refresh')}
                icon={<ArrowsClockwiseIcon size={15} />}
                onClick={() => void loadAgent()}
              />
            )}
            {agent && view === 'summary' && (
              <MenuRoot>
                <MenuTrigger
                  render={
                    <IconButton
                      ref={identityMenu}
                      hint="familiar"
                      size="sm"
                      aria-label="Agent profile actions"
                      title="More actions"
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
                  <MenuSeparator />
                  <MenuItem
                    onClick={() => handleCopyText(agent.id, 'Agent ID')}
                  >
                    <CopyIcon size={14} aria-hidden="true" />
                    <span>Copy Agent ID</span>
                  </MenuItem>
                  <MenuItem
                    onClick={() => handleCopyText(`@${agent.name}`, '@mention')}
                  >
                    <AtIcon size={14} aria-hidden="true" />
                    <span>Copy @mention</span>
                  </MenuItem>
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
                  <MenuSeparator />
                  <MenuItem
                    disabled={saving}
                    onClick={() => {
                      if (agent.archived) {
                        void handlePatchAgent({ archived: false });
                      } else {
                        setArchiveConfirmOpen(true);
                      }
                    }}
                  >
                    {agent.archived ? (
                      <ArchiveOffIcon size={14} aria-hidden="true" />
                    ) : (
                      <ArchiveIcon size={14} aria-hidden="true" />
                    )}
                    <span>{agent.archived ? 'Unarchive agent' : 'Archive agent'}</span>
                  </MenuItem>
                </MenuPopup>
              </MenuRoot>
            )}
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
        <div className={styles.emptyBlock}>Loading agent details…</div>
      ) : error && !agent ? (
        <div className={styles.emptyBlock}>
          <span>{error}</span>
          <Button variant="outline" size="xs" onClick={() => void loadAgent()}>
            Retry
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
          ) : view === 'channel-policy' && focusedPolicyChannel ? (
            <ChannelPolicySubView
              channel={focusedPolicyChannel}
              channelDisplayTitle={focusedPolicyChannelTitle}
              defaultMode={policyData?.defaults.defaultTriggerMode ?? 'mention'}
              defaultSmartGuide={policyData?.defaults.defaultSmartGuide ?? null}
              defaultAcceptMode={
                policyData?.defaults.defaultAcceptUsers?.mode ?? 'all'
              }
              canEdit={canEditPolicy}
              saving={savingPolicy}
              savedNotice={policySavedNotice}
              error={policyError}
              pendingConfirmation={pendingAlwaysConfirm}
              onDismissConfirmation={() => setPendingAlwaysConfirm(null)}
              onPatchChannel={(patch, confirmed) =>
                handlePatchChannelPolicy(
                  focusedPolicyChannel.channelId,
                  patch,
                  confirmed,
                )
              }
              onResetToDefault={() =>
                handlePatchChannelPolicy(focusedPolicyChannel.channelId, {
                  triggerMode: null,
                  smartGuide: null,
                  acceptUsers: null,
                })
              }
              onRemoveFromChannel={() =>
                handleRemoveFromChannel(focusedPolicyChannel.channelId)
              }
            />
          ) : view === 'smart-decisions' ? (
            <SmartDecisionsSubView
              decisions={policyData?.recentGateDecisions ?? []}
              channelNameById={channelNameById}
            />
          ) : (
            <>
              {/* Crafted Studio Identity Hero Banner */}
              <header
                className={styles.identityCard}
                aria-label={`${agent.name} identity`}
              >
                <DotPattern size={18} dotRadius={0.9} topWash={false} className={styles.heroDots} />
                <div className={styles.heroBannerInner}>
                  <div className={styles.heroTopRow}>
                    <button
                      type="button"
                      className={styles.heroAvatarBtn}
                      title={t('agents:profile.changeAvatar', 'Change avatar')}
                      aria-label={t('agents:profile.changeAvatar', 'Change avatar')}
                      onClick={() => setAvatarOpen(true)}
                    >
                      <Avatar
                        src={agent.avatarUrl || undefined}
                        alt={agent.name}
                        fallback={agent.name}
                        fallbackSurface="subtle"
                        size="fill"
                        shape="squircle"
                      />
                      <span
                        className={styles.avatarStatusBadge}
                        data-online={agent.status === 'online'}
                        aria-hidden="true"
                      />
                    </button>

                    <div className={styles.heroMain}>
                      <div className={styles.identityName}>
                        {editingName ? (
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
                        ) : (
                          <h2 className={styles.identityHeading}>{agent.name}</h2>
                        )}
                      </div>

                      {!editingName && (
                        <div className={styles.heroMetaRow}>
                          <span
                            className={styles.metaStatusPill}
                            data-online={agent.status === 'online'}
                          >
                            <span className={styles.metaStatusDot} aria-hidden="true" />
                            <span>
                              {agent.status === 'online'
                                ? t('agents:status.online', 'Online')
                                : t('agents:status.offline', 'Offline')}
                            </span>
                          </span>
                          <span className={styles.metaHarnessPill}>
                            <HarnessIcon cliId={agent.cliId} size={12} />
                            <span>{agent.cliId}</span>
                          </span>
                          {agent.archived && (
                            <Badge tone="neutral">{t('agents:status.archived', 'Archived')}</Badge>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {!editingName && (
                    <div className={styles.heroActionBar}>
                      <Button
                        size="sm"
                        variant="prominent"
                        aria-label={`Message ${agent.name}`}
                        onClick={() => onOpenDm(agent.id)}
                      >
                        <ChatCircleIcon size={15} aria-hidden="true" />
                        <span>Message</span>
                      </Button>
                      {primarySession && (
                        <Button
                          size="sm"
                          variant="subtle"
                          aria-label={t('agents:profile.openTerminal', 'Open terminal')}
                          title={`Open terminal for ${
                            formatChannelTitleById(
                              primarySession.channelId,
                              primarySession.channelName,
                            ) ||
                            primarySession.title ||
                            primarySession.sessionId
                          }`}
                          onClick={() =>
                            onOpenTerminal(primarySession.sessionId, {
                              agentId: agent.id,
                              channelId: primarySession.channelId,
                            })
                          }
                        >
                          <TerminalWindowIcon size={14} aria-hidden="true" />
                          <span>{t('agents:terminal.shortLabel', 'Terminal')}</span>
                        </Button>
                      )}
                    </div>
                  )}

                  {editingName && (
                    <div className={styles.heroActionsRow}>
                      <div className={styles.nameActions}>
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
                      </div>
                    </div>
                  )}

                  {!editingName && copyToast && (
                    <div className={styles.toastRow}>
                      <span className={styles.toastInline} role="status">
                        <CheckIcon
                          size={12}
                          style={{ verticalAlign: '-2px', marginRight: 3 }}
                        />
                        {copyToast}
                      </span>
                    </div>
                  )}

                  {editingName && nameError && (
                    <p
                      id={nameMessageId}
                      role="alert"
                      className="m-0 text-body-sm text-danger"
                    >
                      {nameError}
                    </p>
                  )}
                </div>
              </header>

              {/* 4-Tab Navigation */}
              <section
                className={styles.work}
                aria-label={`${agent.name} settings`}
              >
                <div className={styles.tabsShell}>
                  <Tabs
                    variant="panel"
                    label={`${agent.name} sections`}
                    value={tab}
                    items={tabItems}
                    onValueChange={handleTabChange}
                  />
                </div>

                {quotaError && (
                  <div style={{ marginTop: 'var(--space-3)' }}>
                    <QuotaErrorBanner
                      message={quotaError.message}
                      resource={quotaError.resource}
                      onDismiss={() => setQuotaError(null)}
                    />
                  </div>
                )}

                {actionError && (
                  <div
                    role="alert"
                    className={styles.alertBox}
                    style={{ marginTop: 'var(--space-3)' }}
                  >
                    {actionError}
                  </div>
                )}

                {/* TAB 1: OVERVIEW */}
                {tab === 'overview' && (
                  <div className={styles.tabPanel}>
                    <div className={styles.sectionBlock}>
                      <Field
                        label={t('agents:profile.description', 'Description')}
                        optional
                        description={t(
                          'agents:profile.descriptionHint',
                          'Short summary shown on the agent card and used by Smart mode.',
                        )}
                      >
                        <Input
                          value={draftDescription}
                          disabled={saving}
                          placeholder={t(
                            'agents:profile.descriptionPlaceholder',
                            'What is this agent good at?',
                          )}
                          onChange={(event) =>
                            setDraftDescription(event.target.value.slice(0, 280))
                          }
                        />
                      </Field>
                    </div>

                    <div className={styles.sectionBlock}>
                      <Field
                        label={t('agents:profile.instructions', 'System instructions')}
                        optional
                        description={t(
                          'agents:profile.instructionsHint',
                          "System instructions guiding this agent's role and style.",
                        )}
                      >
                        <Textarea
                          rows={5}
                          value={draftInstructions}
                          disabled={saving}
                          placeholder={t(
                            'agents:profile.instructionsPlaceholder',
                            'Define role, tone, and collaboration guidelines…',
                          )}
                          onChange={(event) =>
                            setDraftInstructions(event.target.value)
                          }
                        />
                      </Field>
                    </div>

                    <div className={styles.sectionBlock}>
                      <InlineHeader title={t('agents:profile.runtime', 'Runtime')} level={3} />
                      <SettingsGroup>
                        <PreferenceRow
                          icon={<HarnessIcon cliId={agent.cliId} size={16} />}
                          title={t('agents:manage.runtimeCli', 'Runtime / CLI')}
                          subtitle={agent.cliId}
                          trailing={
                            <Badge
                              tone={agent.status === 'online' ? 'success' : 'neutral'}
                            >
                              {agent.status === 'online'
                                ? t('agents:status.online', 'Online')
                                : t('agents:status.offline', 'Offline')}
                            </Badge>
                          }
                        />
                        <AgentRuntimeRows
                          agentId={agent.id}
                          status={agent.status}
                          canManage={agent.canManageRuntime ?? agent.canManage}
                          runtime={agent.runtime}
                          runtimeSchema={agent.runtimeSchema}
                          disabled={saving}
                          onPatchRuntime={handlePatchRuntime}
                        />
                        <PreferenceRow
                          icon={<FolderSimpleIcon size={16} />}
                          title={t('agents:profile.workingDir', 'Working directory')}
                          subtitle={
                            <code className={styles.monoCode}>
                              {agent.workingDir || '—'}
                            </code>
                          }
                          trailing={
                            agent.workingDir ? (
                              <IconButton
                                aria-label={t(
                                  'agents:profile.copyWorkingDir',
                                  'Copy working directory',
                                )}
                                title={t('agents:profile.copyPath', 'Copy path')}
                                size="sm"
                                icon={<CopyIcon size={15} aria-hidden="true" />}
                                onClick={() =>
                                  handleCopyText(agent.workingDir!, 'path')
                                }
                              />
                            ) : undefined
                          }
                        />
                        {onOpenWorkshop && (() => {
                          const staticCap = capabilitiesData?.capabilities.find(
                            (c) => c.pluginId === 'bub.static-serve' && c.enabled,
                          );
                          const isOnline = capabilitiesData?.botOnline ?? agent.status === 'online';
                          const mountPrefixes = staticCap?.appliedMounts.length
                            ? staticCap.appliedMounts.map((m) => `/${m.prefix}`)
                            : ['/out', '/workspace'];
                          const subtitleText = staticCap
                            ? staticCap.mode === 'gateway_tunnel' && !isOnline
                              ? t(
                                  'agents:workshop.staticServe.agentRow.botOffline',
                                  'Bot offline · {count} mounts',
                                  { count: mountPrefixes.length },
                                )
                              : t(
                                  'agents:workshop.staticServe.agentRow.active',
                                  'Active · {mounts}',
                                  { mounts: mountPrefixes.join(', ') },
                                )
                            : t('agents:workshop.staticServe.agentRow.notEnabled', 'Not enabled');

                          return (
                            <div data-testid="agent-static-serve-row">
                              <PreferenceRow
                                icon={<GlobeIcon size={16} />}
                                title={t('agents:workshop.staticServe.title', 'Static File Server')}
                                subtitle={subtitleText}
                                trailing={
                                  <Button
                                    variant="quiet"
                                    size="xs"
                                    data-testid="agent-static-serve-action"
                                    onClick={() => {
                                      if (staticCap) {
                                        onOpenWorkshop({
                                          installationId: staticCap.installationId,
                                          pluginId: 'bub.static-serve',
                                        });
                                      } else {
                                        onOpenWorkshop({
                                          pluginId: 'bub.static-serve',
                                          botId: agent.id,
                                        });
                                      }
                                    }}
                                  >
                                    {staticCap
                                      ? t('agents:workshop.staticServe.agentRow.configure', 'Configure')
                                      : t('agents:workshop.staticServe.agentRow.enable', 'Enable')}
                                  </Button>
                                }
                              />
                            </div>
                          );
                        })()}
                        <PreferenceRow
                          icon={<WrenchIcon size={16} />}
                          title={t('agents:profile.agentId', 'Agent ID')}
                          subtitle={
                            <code className={styles.monoCode} title={agent.id}>
                              {agent.id}
                            </code>
                          }
                          trailing={
                            <IconButton
                              aria-label={t('agents:profile.copyAgentId', 'Copy agent ID')}
                              title={t('agents:profile.copyAgentIdTitle', 'Copy Agent ID')}
                              size="sm"
                              icon={<CopyIcon size={15} aria-hidden="true" />}
                              onClick={() => handleCopyText(agent.id, 'Agent ID')}
                            />
                          }
                        />
                      </SettingsGroup>
                    </div>
                  </div>
                )}

                {/* TAB 2: CHANNELS */}
                {tab === 'channels' && (
                  <div className={styles.tabPanel}>
                    <AgentChannelsTab
                      agentName={agent.name}
                      currentUserId={currentUserId}
                      policyData={policyData}
                      loading={policyLoading}
                      error={policyError}
                      savingDefaults={savingPolicy}
                      savedNotice={policySavedNotice}
                      agentChannels={agent.channels}
                      allChannels={allChannels}
                      onPatchDefaults={handlePatchDefaults}
                      onAddToChannel={handleAddToChannelById}
                      onOpenChannel={onOpenChannel}
                      onSelectChannelPolicy={(chId) => {
                        setFocusedPolicyChannelId(chId);
                        setPendingAlwaysConfirm(null);
                        setView('channel-policy');
                      }}
                      onOpenSmartDecisions={() => setView('smart-decisions')}
                    />
                  </div>
                )}

                {/* TAB 3: SCHEDULES */}
                {tab === 'schedules' && (
                  <div className={styles.tabPanel}>
                    <AgentSchedulesTab
                      agentId={agent.id}
                      agentName={agent.name}
                      channels={agent.channels
                        .filter((c) => c.kind === 'channel')
                        .map((c) => {
                          const known = channelsById.get(c.channelId);
                          return {
                            id: c.channelId,
                            name: known?.name ?? c.name,
                            kind: known?.kind ?? c.kind,
                            topic: known?.topic ?? c.topic,
                            autoTitleStatus: known?.autoTitleStatus,
                          };
                        })}
                      apiBaseUrl={serverHttp}
                      apiFetch={apiFetch}
                      refreshSignal={scheduleRefreshSignal}
                      scheduleProgressById={scheduleProgressById}
                      onSelectChannel={onOpenChannel}
                      onOpenMessage={onOpenMessage}
                    />
                  </div>
                )}

                {/* TAB 4: ACTIVITY */}
                {tab === 'activity' && (
                  <div className={styles.tabPanel}>
                    {agent.pendingAsks.length > 0 && (
                      <div className={styles.sectionBlock}>
                        <InlineHeader
                          title={`Pending approvals (${agent.pendingAsks.length})`}
                          level={3}
                        />
                        <SettingsGroup>
                          {agent.pendingAsks.map((ask) => (
                            <PreferenceRow
                              key={ask.askId}
                              title={ask.title || 'Pending confirmation'}
                              subtitle={ask.prompt || ask.askId}
                              trailing={<Badge tone="neutral">Waiting</Badge>}
                            />
                          ))}
                        </SettingsGroup>
                      </div>
                    )}

                    <div className={styles.sectionBlock}>
                      <InlineHeader
                        title={`Sessions (${agent.sessions.length})`}
                        level={3}
                      />
                      <SettingsGroup>
                        {sortedSessions.length === 0 ? (
                          <div className={styles.emptyBlock}>
                            <TerminalWindowIcon size={18} />
                            <span>No active sessions</span>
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
                                      {formatChannelTitleById(s.channelId, s.channelName) ||
                                        s.title ||
                                        s.sessionId}
                                      {isCurrentChannel ? ' · Current' : ''}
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
                                    <span>Logs</span>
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
                                      Stop
                                    </Button>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </SettingsGroup>
                    </div>

                    <div className={styles.sectionBlock}>
                      <div className={styles.activityFilterRow}>
                        <InlineHeader
                          title={`Recent messages (${filteredRecentMessages.length})`}
                          level={3}
                        />
                        {recentMessageChannels.length > 1 && (
                          <Select
                            label="Filter by channel"
                            variant="compact"
                            size="xs"
                            align="end"
                            value={activityChannelFilter}
                            groups={activityFilterGroups}
                            onValueChange={setActivityChannelFilter}
                          />
                        )}
                      </div>
                      <SettingsGroup>
                        {filteredRecentMessages.length === 0 ? (
                          <div className={styles.emptyBlock}>
                            <WrenchIcon size={18} />
                            <span>No recent messages</span>
                          </div>
                        ) : (
                          filteredRecentMessages.map((msg) => (
                            <button
                              key={msg.id}
                              type="button"
                              className={styles.messageRowBtn}
                              onClick={() => {
                                if (onOpenMessage) {
                                  onOpenMessage(msg.channelId, msg.id);
                                } else {
                                  onOpenChannel(msg.channelId);
                                }
                              }}
                            >
                              <div className={styles.messageRowTop}>
                                <span>{formatChannelTitleById(msg.channelId, msg.channelName)}</span>
                                <span>{formatRelativeTime(msg.createdAt)}</span>
                              </div>
                              <div className={styles.messageRowContent}>
                                {msg.content}
                              </div>
                            </button>
                          ))
                        )}
                      </SettingsGroup>
                    </div>
                  </div>
                )}
              </section>

              {/* Sticky Save Footer for Overview */}
              {tab === 'overview' && identityDirty && (
                <div className={styles.saveFooter}>
                  <div className={styles.saveFooterInner}>
                    <span className={styles.dirtyIndicator}>
                      <span className={styles.dirtyDot} aria-hidden="true" />
                      <span>Unsaved changes</span>
                    </span>
                    <div className={styles.saveFooterButtons}>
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
          description="Archived agents are hidden from the default list without deleting their sessions. You can unarchive at any time."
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
