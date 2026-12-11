import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getChannelDisplayName,
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { InlineHeader } from '../../design-system/ui/Header';
import { Input } from '../../design-system/ui/Input';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { Select, type SelectGroup } from '../../design-system/ui/Select';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { Textarea } from '../../design-system/ui/Textarea';
import {
  AtIcon,
  CaretRightIcon,
  ChatCircleIcon,
  CheckIcon,
  HashIcon,
  LightningIcon,
  LockIcon,
  PlusIcon,
  SparklesIcon,
  TrashIcon,
} from '../../design-system/icons/index';
import styles from './AgentChannelsPolicyTab.module.css';
import type {
  AcceptUserMode,
  AcceptUserPolicy,
  AgentChannelItem,
  AgentReplyPoliciesResponse,
  ChannelReplyPolicyItem,
  SmartGateDecisionItem,
  TriggerMode,
} from './types';

export interface ChannelSummaryItem {
  id: string;
  name: string;
  topic: string;
  kind?: 'channel' | 'dm';
  autoTitleStatus?: ChannelAutoTitleStatus;
}

export function formatTriggerLabel(mode: TriggerMode): string {
  if (mode === 'always') return 'Always';
  if (mode === 'smart') return 'Smart';
  return '@ Mention';
}

function formatAcceptLabel(mode: AcceptUserMode): string {
  if (mode === 'owner_only') return 'Owner only';
  if (mode === 'allowlist') return 'Allowlist';
  return 'Everyone';
}

function parseUserIdList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\s,，]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function formatRelativeIso(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

const DEFAULT_TRIGGER_GROUPS: readonly SelectGroup[] = [
  {
    label: 'Reply mode',
    options: [
      {
        value: 'mention',
        label: '@ Mention',
        description: 'Only reply when explicitly mentioned',
        leading: <AtIcon size={15} />,
      },
      {
        value: 'always',
        label: 'Always',
        description: 'Reply to every message in the channel',
        leading: <LightningIcon size={15} />,
      },
      {
        value: 'smart',
        label: 'Smart',
        description: 'Decide autonomously when to chime in',
        leading: <SparklesIcon size={15} />,
      },
    ],
  },
];

const DEFAULT_ACCEPT_GROUPS: readonly SelectGroup[] = [
  {
    label: 'Who can trigger',
    options: [
      { value: 'all', label: 'Everyone', description: 'Any member of the channel' },
      { value: 'owner_only', label: 'Owner only', description: 'Only the agent owner' },
      {
        value: 'allowlist',
        label: 'Allowlist',
        description: 'Specific user IDs only',
      },
    ],
  },
];

/* ─────────────────────────────────────────────────────────────────────────────
 * Main "Channels" Tab (List-first + compact iOS-style Default Policy + Decisions row)
 * ─────────────────────────────────────────────────────────────────────────── */

export function AgentChannelsTab({
  agentName,
  currentUserId,
  policyData,
  loading,
  error,
  savingDefaults,
  savedNotice,
  agentChannels,
  allChannels,
  onPatchDefaults,
  onAddToChannel,
  onOpenChannel,
  onSelectChannelPolicy,
  onOpenSmartDecisions,
}: {
  agentName: string;
  currentUserId: string;
  policyData: AgentReplyPoliciesResponse | null;
  loading: boolean;
  error: string | null;
  savingDefaults: boolean;
  savedNotice: string | null;
  agentChannels: readonly AgentChannelItem[];
  allChannels: readonly ChannelSummaryItem[];
  onPatchDefaults: (patch: {
    defaultTriggerMode?: TriggerMode;
    defaultSmartGuide?: string | null;
    defaultAcceptUsers?: AcceptUserPolicy;
  }) => Promise<void>;
  onAddToChannel: (channelId: string) => Promise<void>;
  onOpenChannel: (channelId: string) => void;
  onSelectChannelPolicy: (channelId: string) => void;
  onOpenSmartDecisions: () => void;
}) {
  const { t } = useTranslation(['chat']);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [selectedAddChannelId, setSelectedAddChannelId] = useState('');
  const [addingChannel, setAddingChannel] = useState(false);
  const channelsById = useMemo(
    () => new Map(allChannels.map((c) => [c.id, c])),
    [allChannels],
  );

  const defaultMode: TriggerMode = policyData?.defaults.defaultTriggerMode ?? 'mention';
  const defaultGuideId = useId();
  const defaultAllowedId = useId();
  const defaultAcceptMode: AcceptUserMode =
    policyData?.defaults.defaultAcceptUsers?.mode ?? 'all';
  const serverGuide = policyData?.defaults.defaultSmartGuide ?? '';
  const serverAllowed = (
    policyData?.defaults.defaultAcceptUsers?.allowedUserIds ?? []
  ).join(', ');

  const [guideDraft, setGuideDraft] = useState(serverGuide);
  const [allowedDraft, setAllowedDraft] = useState(serverAllowed);

  useEffect(() => {
    setGuideDraft(serverGuide);
  }, [serverGuide]);

  useEffect(() => {
    setAllowedDraft(serverAllowed);
  }, [serverAllowed]);

  const canEdit = !policyData?.ownerUserId || policyData.ownerUserId === currentUserId;

  const unjoinedChannels = useMemo(() => {
    const joinedIds = new Set(agentChannels.map((c) => c.channelId));
    return allChannels.filter((c) => c.kind !== 'dm' && !joinedIds.has(c.id));
  }, [agentChannels, allChannels]);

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

  const unjoinedGroups: readonly SelectGroup[] = useMemo(
    () => [
      {
        label: 'Channels',
        options: unjoinedChannels.map((ch) => ({
          value: ch.id,
          label: getChannelDisplayTitle(ch, t),
        })),
      },
    ],
    [unjoinedChannels, t],
  );

  const handleInvite = async () => {
    if (!selectedAddChannelId || addingChannel) return;
    setAddingChannel(true);
    try {
      await onAddToChannel(selectedAddChannelId);
      setInviteOpen(false);
    } finally {
      setAddingChannel(false);
    }
  };

  const channelsList = policyData?.channels ?? [];
  const decisionsCount = policyData?.recentGateDecisions.length ?? 0;
  const guideDirty = guideDraft.trim() !== serverGuide.trim();
  const allowedDirty =
    parseUserIdList(allowedDraft).join(',') !==
    parseUserIdList(serverAllowed).join(',');

  return (
    <div className={styles.root} data-testid="agent-channels-policy-tab">
      {error && (
        <div role="alert" className={styles.errorBox}>
          {error}
        </div>
      )}

      {/* 1. Joined Channels — Primary focus at the top */}
      <section className={styles.section} aria-label="Joined channels">
        <div className={styles.sectionBar}>
          <InlineHeader
            title={`Joined channels (${channelsList.length})`}
            level={3}
          />
          {unjoinedChannels.length > 0 && (
            <Button
              size="xs"
              variant="quiet"
              onClick={() => setInviteOpen((v) => !v)}
            >
              <PlusIcon size={13} />
              <span>Add</span>
            </Button>
          )}
        </div>

        <SettingsGroup>
          {inviteOpen && unjoinedChannels.length > 0 && (
            <div className={styles.inviteRow}>
              <div className={styles.inviteSelectWrap}>
                <Select
                  label="Select channel"
                  variant="compact"
                  size="sm"
                  value={selectedAddChannelId}
                  groups={unjoinedGroups}
                  onValueChange={setSelectedAddChannelId}
                />
              </div>
              <Button
                size="xs"
                variant="prominent"
                loading={addingChannel}
                onClick={() => void handleInvite()}
              >
                Add
              </Button>
            </div>
          )}

          {loading && !policyData ? (
            <div className={styles.emptyBlock}>Loading channels…</div>
          ) : channelsList.length === 0 ? (
            <div className={styles.emptyBlock}>
              <HashIcon size={18} />
              <span>Not in any channels yet</span>
              <span>
                Add this agent to a channel above, or mention @{agentName} in chat.
              </span>
            </div>
          ) : (
            channelsList.map((ch) => {
              const isDm = ch.channelKind === 'dm';
              const isOverride =
                ch.effective.source.triggerMode === 'channel' ||
                ch.effective.source.triggerMode === 'legacy_auto_reply';
              const acceptNote =
                ch.effective.acceptUsers.mode === 'owner_only'
                  ? ' · Owner only'
                  : ch.effective.acceptUsers.mode === 'allowlist'
                    ? ' · Allowlist'
                    : '';
              const subtitle = isDm
                ? 'Direct message'
                : `${isOverride ? 'Custom' : 'Default'}${acceptNote}${
                    ch.effective.triggerMode === 'smart' && ch.override.smartGuide
                      ? ` · ${ch.override.smartGuide}`
                      : ''
                  }`;

              return (
                <button
                  key={ch.channelId}
                  type="button"
                  className={styles.navRowBtn}
                  data-channel-policy-row={ch.channelId}
                  onClick={() => {
                    if (isDm) onOpenChannel(ch.channelId);
                    else onSelectChannelPolicy(ch.channelId);
                  }}
                >
                  <PreferenceRow
                    icon={
                      isDm ? <ChatCircleIcon size={15} /> : <HashIcon size={15} />
                    }
                    title={(() => {
                      const known = channelsById.get(ch.channelId);
                      return known ? getChannelDisplayName(known, t) : ch.channelName;
                    })()}
                    subtitle={subtitle}
                    trailing={
                      <span className={styles.rowTrailing}>
                        <span
                          className={styles.modeText}
                          data-mode={ch.effective.triggerMode}
                        >
                          {formatTriggerLabel(ch.effective.triggerMode)}
                        </span>
                        <CaretRightIcon size={14} aria-hidden="true" />
                      </span>
                    }
                  />
                </button>
              );
            })
          )}
        </SettingsGroup>
      </section>

      {/* 2. Default Policy — Clean iOS/Buzz SettingsGroup with instant-save Select */}
      <section className={styles.section} aria-label="Default policy">
        <div className={styles.sectionBar}>
          <InlineHeader title="Default policy" level={3} />
          {savedNotice && (
            <span className={styles.savedChip} role="status">
              <CheckIcon size={12} />
              <span>{savedNotice}</span>
            </span>
          )}
        </div>

        {!canEdit && (
          <div className={styles.ownerNotice}>
            <LockIcon size={14} />
            <span>Only the agent owner can edit reply policies.</span>
          </div>
        )}

        <SettingsGroup>
          <Select
            variant="preference"
            label="Reply mode"
            description="Applied to channels without a custom override"
            value={defaultMode}
            valueLabel={formatTriggerLabel(defaultMode)}
            groups={DEFAULT_TRIGGER_GROUPS}
            disabled={!canEdit || savingDefaults}
            align="end"
            onValueChange={(next) => {
              void onPatchDefaults({ defaultTriggerMode: next as TriggerMode });
            }}
          />

          {defaultMode === 'smart' && (
            <div className={styles.expandedField}>
              <div className={styles.expandedFieldHeader}>
                <label htmlFor={defaultGuideId}>Smart guide</label>
                <span>Optional</span>
              </div>
              <Textarea
                id={defaultGuideId}
                rows={2}
                value={guideDraft}
                disabled={!canEdit || savingDefaults}
                placeholder="e.g. Chime in on architecture reviews and bug triage; skip casual chat."
                onChange={(e) => setGuideDraft(e.target.value)}
              />
              {canEdit && guideDirty && (
                <div className={styles.expandedActions}>
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={savingDefaults}
                    onClick={() => setGuideDraft(serverGuide)}
                  >
                    Reset
                  </Button>
                  <Button
                    size="xs"
                    variant="prominent"
                    loading={savingDefaults}
                    onClick={() =>
                      void onPatchDefaults({
                        defaultSmartGuide: guideDraft.trim() || null,
                      })
                    }
                  >
                    Save guide
                  </Button>
                </div>
              )}
            </div>
          )}

          <Select
            variant="preference"
            label="Who can trigger"
            description="Filter which users can invoke this agent"
            value={defaultAcceptMode}
            valueLabel={formatAcceptLabel(defaultAcceptMode)}
            groups={DEFAULT_ACCEPT_GROUPS}
            disabled={!canEdit || savingDefaults}
            align="end"
            onValueChange={(next) => {
              const mode = next as AcceptUserMode;
              if (mode === 'allowlist') {
                void onPatchDefaults({
                  defaultAcceptUsers: {
                    mode: 'allowlist',
                    allowedUserIds: parseUserIdList(allowedDraft),
                  },
                });
              } else {
                void onPatchDefaults({ defaultAcceptUsers: { mode } });
              }
            }}
          />

          {defaultAcceptMode === 'allowlist' && (
            <div className={styles.expandedField}>
              <div className={styles.expandedFieldHeader}>
                <label htmlFor={defaultAllowedId}>Allowed user IDs</label>
                <span>Comma-separated</span>
              </div>
              <Input
                id={defaultAllowedId}
                value={allowedDraft}
                disabled={!canEdit || savingDefaults}
                placeholder="u-alice, u-bob"
                onChange={(e) => setAllowedDraft(e.target.value)}
              />
              {canEdit && allowedDirty && (
                <div className={styles.expandedActions}>
                  <Button
                    size="xs"
                    variant="prominent"
                    loading={savingDefaults}
                    onClick={() =>
                      void onPatchDefaults({
                        defaultAcceptUsers: {
                          mode: 'allowlist',
                          allowedUserIds: parseUserIdList(allowedDraft),
                        },
                      })
                    }
                  >
                    Save allowlist
                  </Button>
                </div>
              )}
            </div>
          )}
        </SettingsGroup>
      </section>

      {/* 3. Smart Decisions — Single clean drill-down row */}
      <section className={styles.section} aria-label="Smart gate audit">
        <SettingsGroup>
          <button
            type="button"
            className={styles.navRowBtn}
            data-testid="smart-decisions-nav"
            onClick={onOpenSmartDecisions}
          >
            <PreferenceRow
              icon={<SparklesIcon size={15} />}
              title="Recent Smart decisions"
              subtitle="Inspect why this agent replied, reacted, or skipped"
              trailing={
                <span className={styles.rowTrailing}>
                  <span>{decisionsCount}</span>
                  <CaretRightIcon size={14} aria-hidden="true" />
                </span>
              }
            />
          </button>
        </SettingsGroup>
      </section>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Sub-view 1: Per-Channel Policy Settings (← #channelName)
 * ─────────────────────────────────────────────────────────────────────────── */

export function ChannelPolicySubView({
  channel,
  channelDisplayTitle,
  defaultMode,
  defaultSmartGuide,
  defaultAcceptMode,
  canEdit,
  saving,
  savedNotice,
  error,
  pendingConfirmation,
  onDismissConfirmation,
  onPatchChannel,
  onResetToDefault,
  onRemoveFromChannel,
}: {
  channel: ChannelReplyPolicyItem;
  channelDisplayTitle?: string;
  defaultMode: TriggerMode;
  defaultSmartGuide: string | null;
  defaultAcceptMode: AcceptUserMode;
  canEdit: boolean;
  saving: boolean;
  savedNotice: string | null;
  error: string | null;
  pendingConfirmation: { message: string } | null;
  onDismissConfirmation: () => void;
  onPatchChannel: (
    patch: Record<string, unknown>,
    confirmed?: boolean,
  ) => Promise<void>;
  onResetToDefault: () => Promise<void>;
  onRemoveFromChannel: () => Promise<void>;
}) {
  const triggerValue: 'inherit' | TriggerMode = channel.override.triggerMode
    ? channel.override.triggerMode
    : channel.override.autoReply
      ? 'always'
      : 'inherit';

  const acceptValue: 'inherit' | AcceptUserMode = channel.override.acceptUsers
    ? channel.override.acceptUsers.mode
    : 'inherit';

  const serverGuide = channel.override.smartGuide ?? '';
  const serverAllowed = (
    channel.override.acceptUsers?.allowedUserIds ?? []
  ).join(', ');

  const [guideDraft, setGuideDraft] = useState(serverGuide);
  const [allowedDraft, setAllowedDraft] = useState(serverAllowed);
  const [removing, setRemoving] = useState(false);

  useEffect(() => {
    setGuideDraft(serverGuide);
  }, [serverGuide, channel.channelId]);

  useEffect(() => {
    setAllowedDraft(serverAllowed);
  }, [serverAllowed, channel.channelId]);

  const effectiveMode: TriggerMode =
    triggerValue === 'inherit' ? defaultMode : triggerValue;

  const hasOverride = Boolean(
    channel.override.triggerMode ||
      channel.override.smartGuide ||
      channel.override.acceptUsers ||
      channel.override.autoReply,
  );

  const channelTriggerGroups: readonly SelectGroup[] = useMemo(
    () => [
      {
        label: 'Channel override',
        options: [
          {
            value: 'inherit',
            label: `Default (${formatTriggerLabel(defaultMode)})`,
            description: 'Follow the agent default policy',
          },
          {
            value: 'mention',
            label: '@ Mention',
            description: 'Only reply when mentioned',
            leading: <AtIcon size={15} />,
          },
          {
            value: 'always',
            label: 'Always',
            description: 'Reply to every message',
            leading: <LightningIcon size={15} />,
          },
          {
            value: 'smart',
            label: 'Smart',
            description: 'Decide autonomously when to chime in',
            leading: <SparklesIcon size={15} />,
          },
        ],
      },
    ],
    [defaultMode],
  );

  const channelGuideId = useId();
  const channelAllowedId = useId();
  const channelAcceptGroups: readonly SelectGroup[] = useMemo(
    () => [
      {
        label: 'Who can trigger',
        options: [
          {
            value: 'inherit',
            label: `Default (${formatAcceptLabel(defaultAcceptMode)})`,
          },
          { value: 'all', label: 'Everyone' },
          { value: 'owner_only', label: 'Owner only' },
          { value: 'allowlist', label: 'Allowlist' },
        ],
      },
    ],
    [defaultAcceptMode],
  );

  const guideDirty = guideDraft.trim() !== serverGuide.trim();
  const allowedDirty =
    parseUserIdList(allowedDraft).join(',') !==
    parseUserIdList(serverAllowed).join(',');

  return (
    <div className={styles.root} data-testid={`channel-policy-subview-${channel.channelId}`}>
      {error && (
        <div role="alert" className={styles.errorBox}>
          {error}
        </div>
      )}

      {!canEdit && (
        <div className={styles.ownerNotice}>
          <LockIcon size={14} />
          <span>Only the agent owner can edit channel policies.</span>
        </div>
      )}

      {pendingConfirmation && (
        <div className={styles.confirmBanner} role="alert">
          <span>{pendingConfirmation.message}</span>
          <div className={styles.expandedActions}>
            <Button size="xs" variant="subtle" onClick={onDismissConfirmation}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="prominent"
              loading={saving}
              onClick={() => void onPatchChannel({ triggerMode: 'always' }, true)}
            >
              Confirm Always
            </Button>
          </div>
        </div>
      )}

      <section className={styles.section}>
        <div className={styles.sectionBar}>
          <InlineHeader title="Channel policy" level={3} />
          {savedNotice && (
            <span className={styles.savedChip} role="status">
              <CheckIcon size={12} />
              <span>{savedNotice}</span>
            </span>
          )}
        </div>

        <SettingsGroup>
          <Select
            variant="preference"
            label="Reply mode"
            value={triggerValue}
            valueLabel={
              triggerValue === 'inherit'
                ? `Default (${formatTriggerLabel(defaultMode)})`
                : formatTriggerLabel(triggerValue)
            }
            groups={channelTriggerGroups}
            disabled={!canEdit || saving}
            align="end"
            onValueChange={(next) => {
              void onPatchChannel({
                triggerMode: next === 'inherit' ? null : next,
              });
            }}
          />

          {effectiveMode === 'smart' && (
            <div className={styles.expandedField}>
              <div className={styles.expandedFieldHeader}>
                <label htmlFor={channelGuideId}>Channel Smart guide</label>
                <span>Leave empty to inherit</span>
              </div>
              <Textarea
                id={channelGuideId}
                rows={3}
                value={guideDraft}
                disabled={!canEdit || saving}
                placeholder={
                  defaultSmartGuide
                    ? `Inherited: ${defaultSmartGuide}`
                    : 'e.g. Only chime in on deployment errors or UI regressions.'
                }
                onChange={(e) => setGuideDraft(e.target.value)}
              />
              {canEdit && guideDirty && (
                <div className={styles.expandedActions}>
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={saving}
                    onClick={() => setGuideDraft(serverGuide)}
                  >
                    Reset
                  </Button>
                  <Button
                    size="xs"
                    variant="prominent"
                    loading={saving}
                    onClick={() =>
                      void onPatchChannel({
                        smartGuide: guideDraft.trim() || null,
                      })
                    }
                  >
                    Save guide
                  </Button>
                </div>
              )}
            </div>
          )}

          <Select
            variant="preference"
            label="Who can trigger"
            value={acceptValue}
            valueLabel={
              acceptValue === 'inherit'
                ? `Default (${formatAcceptLabel(defaultAcceptMode)})`
                : formatAcceptLabel(acceptValue)
            }
            groups={channelAcceptGroups}
            disabled={!canEdit || saving}
            align="end"
            onValueChange={(next) => {
              if (next === 'inherit') {
                void onPatchChannel({ acceptUsers: null });
              } else if (next === 'allowlist') {
                void onPatchChannel({
                  acceptUsers: {
                    mode: 'allowlist',
                    allowedUserIds: parseUserIdList(allowedDraft),
                  },
                });
              } else {
                void onPatchChannel({ acceptUsers: { mode: next } });
              }
            }}
          />

          {acceptValue === 'allowlist' && (
            <div className={styles.expandedField}>
              <div className={styles.expandedFieldHeader}>
                <label htmlFor={channelAllowedId}>Allowed user IDs</label>
                <span>Comma-separated</span>
              </div>
              <Input
                id={channelAllowedId}
                value={allowedDraft}
                disabled={!canEdit || saving}
                placeholder="u-alice, u-bob"
                onChange={(e) => setAllowedDraft(e.target.value)}
              />
              {canEdit && allowedDirty && (
                <div className={styles.expandedActions}>
                  <Button
                    size="xs"
                    variant="prominent"
                    loading={saving}
                    onClick={() =>
                      void onPatchChannel({
                        acceptUsers: {
                          mode: 'allowlist',
                          allowedUserIds: parseUserIdList(allowedDraft),
                        },
                      })
                    }
                  >
                    Save allowlist
                  </Button>
                </div>
              )}
            </div>
          )}
        </SettingsGroup>
      </section>

      <section className={styles.section}>
        <SettingsGroup>
          {canEdit && hasOverride && (
            <PreferenceRow
              title="Reset to default"
              subtitle="Clear all custom overrides for this channel"
              trailing={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving}
                  onClick={() => void onResetToDefault()}
                >
                  Reset
                </Button>
              }
            />
          )}
          <PreferenceRow
            title="Remove from channel"
            subtitle={`Agent will stop listening in ${channelDisplayTitle || `#${channel.channelName}`}`}
            trailing={
              <Button
                size="xs"
                variant="destructive"
                loading={removing}
                onClick={() => {
                  setRemoving(true);
                  void onRemoveFromChannel().finally(() => setRemoving(false));
                }}
              >
                <TrashIcon size={13} />
                <span>Remove</span>
              </Button>
            }
          />
        </SettingsGroup>
      </section>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Sub-view 2: Recent Smart Gate Decisions (← Smart decisions)
 * ─────────────────────────────────────────────────────────────────────────── */

export function SmartDecisionsSubView({
  decisions,
  channelNameById,
}: {
  decisions: readonly SmartGateDecisionItem[];
  channelNameById: ReadonlyMap<string, string>;
}) {
  return (
    <div className={styles.root} data-testid="smart-decisions-subview">
      <SettingsGroup>
        {decisions.length === 0 ? (
          <div className={styles.emptyBlock}>
            <SparklesIcon size={18} />
            <span>No Smart decisions yet</span>
            <span>
              Enable Smart mode in a channel to inspect why this agent replies or skips.
            </span>
          </div>
        ) : (
          decisions.map((item) => {
            const chName = channelNameById.get(item.channelId) || item.channelId;
            const label =
              item.action === 'reply'
                ? 'Reply'
                : item.action === 'skip'
                  ? 'Skip'
                  : item.action === 'react'
                    ? `React ${item.emoji || ''}`.trim()
                    : 'Fallback';

            return (
              <div
                key={`${item.messageId}-${item.timestamp}`}
                className={styles.decisionRow}
              >
                <div className={styles.decisionTop}>
                  <span className={styles.decisionMeta}>
                    <span className={styles.decisionChannel}>#{chName}</span>
                    <span>·</span>
                    <span>{formatRelativeIso(item.timestamp)}</span>
                    <span>·</span>
                    <span>{Math.round(item.confidence * 100)}%</span>
                    {item.latencyMs > 0 && <span>· {item.latencyMs}ms</span>}
                  </span>
                  <Badge tone={item.action === 'reply' ? 'success' : 'neutral'}>
                    {label}
                  </Badge>
                </div>
                <p className={styles.decisionReason}>{item.reason}</p>
              </div>
            );
          })
        )}
      </SettingsGroup>
    </div>
  );
}
