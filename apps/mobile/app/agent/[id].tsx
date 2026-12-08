import type {
  AgentDetail,
  AgentSchedule,
  BotmuxSession,
  BubaiClient,
} from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBottomSheet } from '@/components/BuzzBottomSheet';
import { BuzzBadge } from '@/components/BuzzComponents';
import { useCopyFeedback, useToast } from '@/components/CopyFeedback';
import {
  SecondaryEmptyState,
  SecondaryHeader,
  SecondaryRow,
  SecondarySection,
  SecondarySegmentedBar,
  SecondarySheetHeader,
  useSecondaryTokens,
  type SecondarySegmentOption,
} from '@/components/SecondarySurface';
import { mobileI18n } from '@/i18n';
import { stripMarkdownPreview } from '@/services/messageContent';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiParticipant,
} from '@/store/BubaiProvider';

type AgentTab = 'overview' | 'channels' | 'schedules' | 'activity';
type OverviewEditField = 'description' | 'instructions';
type AgentChannelItem = AgentDetail['channels'][number];
type AgentRecentMessage = AgentDetail['recentMessages'][number];

const RUN_NOW_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;

function formatRelativeTime(ts?: number | string | null): string {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return mobileI18n.t('common:time.justNow');
  const min = Math.floor(diffSec / 60);
  if (min < 60) {
    return mobileI18n.t('common:time.minutesAgo', {
      defaultValue: '{count}m ago',
      count: min,
    });
  }
  const hr = Math.floor(min / 60);
  if (hr < 24) {
    return mobileI18n.t('common:time.hoursAgo', {
      defaultValue: '{count}h ago',
      count: hr,
    });
  }
  const days = Math.floor(hr / 24);
  return mobileI18n.t('common:time.daysAgo', {
    defaultValue: '{count}d ago',
    count: days,
  });
}

function truncateId(id: string): string {
  if (id.length <= 18) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

/* ── Compact Hero ─────────────────────────────────────────────────────────── */

const AgentHero = memo(function AgentHero({
  agentName,
  agentAvatar,
  agentStatus,
  agentCliId,
  agentArchived,
  openingDm,
  primarySessionId,
  onOpenDm,
  onOpenTerminal,
  onOpenManage,
}: {
  agentName: string;
  agentAvatar?: string;
  agentStatus: string;
  agentCliId: string;
  agentArchived: boolean;
  openingDm: boolean;
  primarySessionId?: string;
  onOpenDm: () => void;
  onOpenTerminal: (sessionId: string) => void;
  onOpenManage: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const isOnline = agentStatus === 'online';

  const handleSecondaryPress = useCallback(() => {
    if (primarySessionId) {
      onOpenTerminal(primarySessionId);
    } else {
      onOpenManage();
    }
  }, [onOpenManage, onOpenTerminal, primarySessionId]);

  const dynamicStyles = useMemo(
    () => ({
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      statusDot: {
        backgroundColor: isOnline ? tokens.statusOnline : tokens.inkSecondary,
      },
      cliTag: { backgroundColor: tokens.rowPressedBg },
      primaryBtn: { backgroundColor: tokens.primaryFill },
      primaryInk: { color: tokens.primaryInk },
      secondaryBtn: {
        backgroundColor: tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
      secondaryPressed: { backgroundColor: tokens.rowPressedBg },
    }),
    [
      isOnline,
      tokens.cardBg,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.primaryFill,
      tokens.primaryInk,
      tokens.rowPressedBg,
      tokens.statusOnline,
    ],
  );

  const primaryBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.heroPrimaryBtn,
      dynamicStyles.primaryBtn,
      openingDm && styles.disabled,
      pressed && !openingDm && styles.pressedFade,
    ],
    [dynamicStyles.primaryBtn, openingDm],
  );

  const secondaryBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.heroSecondaryBtn,
      dynamicStyles.secondaryBtn,
      pressed && dynamicStyles.secondaryPressed,
    ],
    [dynamicStyles.secondaryBtn, dynamicStyles.secondaryPressed],
  );

  return (
    <View style={styles.hero}>
      <View style={styles.heroTop}>
        <BuzzAvatar
          name={agentName}
          uri={agentAvatar}
          size={52}
          isAgent
          status={isOnline ? 'online' : 'offline'}
          backgroundColor={tokens.rowPressedBg}
        />
        <View style={styles.heroInfo}>
          <View style={styles.nameRow}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={[buzzTypography.title, styles.heroName, dynamicStyles.inkPrimary]}
            >
              {agentName}
            </Text>
            {agentArchived && (
              <BuzzBadge
                label={t('agents:profile.archived', 'Archived')}
                tone="neutral"
              />
            )}
          </View>
          <View style={styles.metaRow}>
            <View
              style={[
                styles.statusDot,
                dynamicStyles.statusDot,
                !isOnline && styles.offlineDot,
              ]}
            />
            <Text style={[buzzTypography.caption, dynamicStyles.inkSecondary]}>
              {isOnline ? t('agents:status.online') : t('agents:status.offline')}
            </Text>
            <Text style={[buzzTypography.caption, styles.metaSep, dynamicStyles.inkSecondary]}>
              ·
            </Text>
            <View style={[styles.cliTag, dynamicStyles.cliTag]}>
              <Text
                numberOfLines={1}
                style={[styles.cliTagText, dynamicStyles.inkSecondary]}
              >
                {agentCliId}
              </Text>
            </View>
          </View>
        </View>
      </View>

      <View style={styles.heroActions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('agents:profile.sendMessage', 'Message')}
          testID="agent-message"
          disabled={openingDm}
          onPress={onOpenDm}
          style={primaryBtnStyle}
        >
          <Ionicons name="chatbubble-outline" size={16} color={tokens.primaryInk} />
          <Text style={[buzzTypography.label, dynamicStyles.primaryInk]}>
            {openingDm
              ? t('agents:profile.openingDm', 'Opening…')
              : t('agents:profile.sendMessage', 'Message')}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            primarySessionId
              ? t('agents:progress.trace.openTerminal')
              : t('agents:profile.advancedSettings', 'Advanced')
          }
          onPress={handleSecondaryPress}
          style={secondaryBtnStyle}
        >
          <Ionicons
            name={primarySessionId ? 'terminal-outline' : 'options-outline'}
            size={16}
            color={tokens.inkPrimary}
          />
          <Text style={[buzzTypography.label, dynamicStyles.inkPrimary]}>
            {primarySessionId
              ? t('agents:terminal.shortLabel', 'Terminal')
              : t('agents:profile.advancedSettings', 'Advanced')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

/* ── On-Demand Overview Edit Sheet ────────────────────────────────────────── */

const AgentOverviewEditSheet = memo(function AgentOverviewEditSheet({
  agentId,
  field,
  initialValue,
  client,
  onClose,
  onSaved,
  toast,
}: {
  agentId: string;
  field: OverviewEditField;
  initialValue: string;
  client: BubaiClient | null;
  onClose: () => void;
  onSaved: (updated: AgentDetail) => void;
  toast: (message: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [draft, setDraft] = useState(initialValue);
  const [focused, setFocused] = useState(false);
  const [saving, setSaving] = useState(false);

  const isDescription = field === 'description';
  const isDirty = draft !== initialValue;
  const canSave = Boolean(client && isDirty && !saving);

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handleChangeText = useCallback(
    (next: string) => {
      setDraft(isDescription ? next.slice(0, 280) : next);
    },
    [isDescription],
  );

  const handleSave = useCallback(() => {
    if (!client || !isDirty || saving) return;
    setSaving(true);
    const payload = isDescription
      ? { description: draft.trim() }
      : { systemPrompt: draft };
    void client
      .updateAgent(agentId, payload)
      .then(({ agent: updated }) => {
        onSaved(updated);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        toast(t('agents:profile.savedToast', 'Agent settings saved'));
        onClose();
      })
      .catch((err) => {
        toast(
          t('agents:profile.saveFailed', {
            defaultValue: 'Failed to save: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => {
        setSaving(false);
      });
  }, [agentId, client, draft, isDescription, isDirty, onClose, onSaved, saving, t, toast]);

  const dynamicStyles = useMemo(
    () => ({
      input: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
    }),
    [focused, tokens.cardBorder, tokens.inkPrimary, tokens.inputBg, tokens.primaryFill],
  );

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      keyboardAvoiding
      surfaceColor={tokens.sheetBg}
      backdropLabel={
        isDescription
          ? t('agents:profile.closeEditDescription', 'Close description editor')
          : t('agents:profile.closeEditInstructions', 'Close instructions editor')
      }
      header={
        <SecondarySheetHeader
          title={
            isDescription
              ? t('agents:profile.editDescription', 'Edit description')
              : t('agents:profile.editInstructions', 'Edit system instructions')
          }
          actionText={
            saving
              ? t('common:status.saving', 'Saving…')
              : t('common:actions.save')
          }
          actionLabel={t('agents:profile.saveChanges', 'Save changes')}
          actionDisabled={!canSave}
          onAction={handleSave}
        />
      }
    >
      <View style={styles.sheetBody}>
        <TextInput
          value={draft}
          onChangeText={handleChangeText}
          onFocus={handleFocus}
          onBlur={handleBlur}
          autoFocus
          editable={!saving}
          multiline={!isDescription}
          placeholder={
            isDescription
              ? t('agents:profile.descriptionPlaceholder', 'What is this agent good at?')
              : t(
                  'agents:profile.instructionsPlaceholder',
                  'Define role, tone, and collaboration guidelines…',
                )
          }
          placeholderTextColor={tokens.inkSecondary}
          accessibilityLabel={
            isDescription
              ? t('agents:profile.descriptionLabel', 'Agent description')
              : t('agents:profile.instructions', 'System instructions')
          }
          style={[
            buzzTypography.body,
            styles.sheetInput,
            !isDescription && styles.sheetTextarea,
            dynamicStyles.input,
          ]}
        />
      </View>
    </BuzzBottomSheet>
  );
});

/* ── Tab 1: Overview ──────────────────────────────────────────────────────── */

const OverviewTab = memo(function OverviewTab({
  detail,
  onEditField,
  onCopy,
}: {
  detail: AgentDetail;
  onEditField: (field: OverviewEditField) => void;
  onCopy: (value: string, message: string) => void;
}) {
  const { t } = useTranslation();

  const handleEditDescription = useCallback(() => {
    onEditField('description');
  }, [onEditField]);

  const handleEditInstructions = useCallback(() => {
    onEditField('instructions');
  }, [onEditField]);

  const handleCopyWorkingDir = useCallback(() => {
    if (!detail.workingDir) return;
    onCopy(
      detail.workingDir,
      t('agents:profile.copiedWorkingDir', 'Working directory copied'),
    );
  }, [detail.workingDir, onCopy, t]);

  const handleCopyAgentId = useCallback(() => {
    onCopy(detail.id, t('agents:profile.copiedAgentId', 'Agent ID copied'));
  }, [detail.id, onCopy, t]);

  const shortId = useMemo(() => truncateId(detail.id), [detail.id]);
  const isOnline = detail.status === 'online';

  return (
    <View style={styles.tabBody}>
      <SecondarySection
        title={t('agents:profile.aboutAndInstructions', 'About & Instructions')}
      >
        <SecondaryRow
          title={t('agents:profile.description', 'Description')}
          subtitle={
            detail.description?.trim() ||
            t('agents:profile.notSetTapToAdd', 'Not set, tap to add')
          }
          subtitleLines={2}
          onPress={handleEditDescription}
        />
        <SecondaryRow
          title={t('agents:profile.instructions', 'System instructions')}
          subtitle={
            detail.systemPrompt?.trim() ||
            t('agents:profile.notSetTapToAdd', 'Not set, tap to add')
          }
          subtitleLines={3}
          onPress={handleEditInstructions}
        />
      </SecondarySection>

      <SecondarySection title={t('agents:profile.runtime', 'Runtime')}>
        <SecondaryRow
          title={t('agents:profile.runtime', 'Runtime')}
          subtitle={detail.cliId}
          showChevron={false}
          trailing={
            <BuzzBadge
              label={isOnline ? t('agents:status.online') : t('agents:status.offline')}
              tone={isOnline ? 'success' : 'neutral'}
            />
          }
        />
        <SecondaryRow
          title={t('agents:profile.workingDir', 'Working directory')}
          subtitle={
            detail.workingDir ||
            t('agents:profile.notConfigured', 'Not configured')
          }
          trailingIcon={detail.workingDir ? 'copy-outline' : undefined}
          showChevron={false}
          onPress={detail.workingDir ? handleCopyWorkingDir : undefined}
        />
        <SecondaryRow
          testID="agent-copy-id"
          accessibilityLabel={t('agents:profile.copyAgentId', 'Copy agent ID')}
          title={t('agents:profile.agentId', 'Agent ID')}
          subtitle={shortId}
          trailingIcon="copy-outline"
          showChevron={false}
          onPress={handleCopyAgentId}
        />
      </SecondarySection>
    </View>
  );
});

/* ── Tab 2: Channels ──────────────────────────────────────────────────────── */

const ChannelItemRow = memo(function ChannelItemRow({
  channel,
  onOpenChannel,
}: {
  channel: AgentChannelItem;
  onOpenChannel: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handlePress = useCallback(() => {
    onOpenChannel(channel.channelId);
  }, [channel.channelId, onOpenChannel]);

  const prefixStyle = useMemo(
    () => ({ color: tokens.inkSecondary }),
    [tokens.inkSecondary],
  );

  return (
    <SecondaryRow
      leading={
        <Text style={[styles.channelPrefix, prefixStyle]}>
          {channel.kind === 'dm' ? '@' : '#'}
        </Text>
      }
      title={channel.name}
      subtitle={channel.topic || undefined}
      trailing={
        <BuzzBadge
          label={
            channel.autoReply || channel.kind === 'dm'
              ? t('agents:channels.autoReply', 'Auto-reply')
              : t('agents:channels.mentionOnly', '@Mention')
          }
          tone={channel.autoReply ? 'success' : 'neutral'}
        />
      }
      onPress={handlePress}
    />
  );
});

const ChannelsTab = memo(function ChannelsTab({
  channels,
  onOpenChannel,
  onOpenManage,
}: {
  channels: readonly AgentChannelItem[];
  onOpenChannel: (channelId: string) => void;
  onOpenManage: () => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.tabBody}>
      {channels.length === 0 ? (
        <SecondaryEmptyState
          icon="chatbubbles-outline"
          title={t('agents:channels.emptyTitle', 'No channels joined yet')}
          description={t(
            'agents:channels.emptyDescription',
            'Add this agent to channels in Advanced settings.',
          )}
          actionLabel={t('agents:profile.advancedSettings', 'Advanced')}
          actionVariant="secondary"
          onAction={onOpenManage}
        />
      ) : (
        <>
          <SecondarySection dividerInset={46}>
            {channels.map((ch) => (
              <ChannelItemRow
                key={ch.channelId}
                channel={ch}
                onOpenChannel={onOpenChannel}
              />
            ))}
          </SecondarySection>

          <SecondarySection>
            <SecondaryRow
              title={t(
                'agents:channels.manageLink',
                'Manage channels & reply policy',
              )}
              icon="options-outline"
              onPress={onOpenManage}
            />
          </SecondarySection>
        </>
      )}
    </View>
  );
});

/* ── Tab 3: Schedules ─────────────────────────────────────────────────────── */

const ScheduleItemRow = memo(function ScheduleItemRow({
  schedule,
  running,
  toggling,
  onToggleEnabled,
  onRunNow,
}: {
  schedule: AgentSchedule;
  running: boolean;
  toggling: boolean;
  onToggleEnabled: (scheduleId: string, nextEnabled: boolean) => void;
  onRunNow: (schedule: AgentSchedule) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleToggle = useCallback(
    (next: boolean) => {
      onToggleEnabled(schedule.id, next);
    },
    [onToggleEnabled, schedule.id],
  );

  const handleRunNow = useCallback(() => {
    onRunNow(schedule);
  }, [onRunNow, schedule]);

  const scheduleMeta = useMemo(() => {
    if (schedule.cronExpr) return schedule.cronExpr;
    if (schedule.intervalSec) {
      return t('agents:schedule.interval.minutes', {
        count: Math.max(1, Math.round(schedule.intervalSec / 60)),
      });
    }
    return t('agents:schedule.onceShort', 'Once');
  }, [schedule.cronExpr, schedule.intervalSec, t]);

  const dynamicStyles = useMemo(
    () => ({
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      runBtn: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const runBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.runBtn,
      dynamicStyles.runBtn,
      running && styles.disabled,
      pressed && !running && styles.pressedFade,
    ],
    [dynamicStyles.runBtn, running],
  );

  return (
    <View style={styles.scheduleRow}>
      <View style={styles.scheduleTop}>
        <Text
          numberOfLines={1}
          style={[buzzTypography.titleSmall, styles.scheduleTitle, dynamicStyles.inkPrimary]}
        >
          {schedule.title || schedule.prompt.slice(0, 32)}
        </Text>
        <Switch
          accessibilityLabel={t('agents:schedule.toggleLabel', {
            defaultValue: 'Toggle schedule {name}',
            name: schedule.title || schedule.id,
          })}
          value={schedule.enabled}
          disabled={toggling}
          onValueChange={handleToggle}
        />
      </View>

      <Text
        numberOfLines={2}
        style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}
      >
        {schedule.prompt}
      </Text>

      <View style={styles.scheduleFooter}>
        <Text style={[styles.monoSmall, dynamicStyles.inkSecondary]}>
          {scheduleMeta}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('agents:schedule.runNow', 'Run now')}
          disabled={running}
          hitSlop={RUN_NOW_HIT_SLOP}
          onPress={handleRunNow}
          style={runBtnStyle}
        >
          <Ionicons name="play" size={11} color={tokens.inkPrimary} />
          <Text style={[buzzTypography.micro, dynamicStyles.inkPrimary]}>
            {running
              ? t('agents:schedule.triggering', 'Running…')
              : t('agents:schedule.runNow', 'Run now')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

const SchedulesTab = memo(function SchedulesTab({
  schedules,
  isLoading,
  client,
  onRefetch,
  toast,
}: {
  schedules?: readonly AgentSchedule[];
  isLoading: boolean;
  client: BubaiClient | null;
  onRefetch: () => Promise<unknown>;
  toast: (message: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [togglingScheduleId, setTogglingScheduleId] = useState<string | null>(null);

  const handleToggleEnabled = useCallback(
    (scheduleId: string, nextEnabled: boolean) => {
      if (!client || togglingScheduleId) return;
      setTogglingScheduleId(scheduleId);
      void client
        .updateSchedule(scheduleId, { enabled: nextEnabled })
        .then(() => onRefetch())
        .catch((err) => {
          toast(
            t('agents:schedule.updateFailed', {
              defaultValue: 'Failed to update schedule: {reason}',
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          setTogglingScheduleId(null);
        });
    },
    [client, onRefetch, t, toast, togglingScheduleId],
  );

  const handleRunNow = useCallback(
    (schedule: AgentSchedule) => {
      if (!client || runningScheduleId) return;
      setRunningScheduleId(schedule.id);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      void client
        .runScheduleNow(schedule.id)
        .then(() => {
          toast(t('agents:schedule.triggered', 'Schedule triggered'));
        })
        .catch((err) => {
          toast(
            t('agents:schedule.triggerFailed', {
              defaultValue: 'Failed to run schedule: {reason}',
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          setRunningScheduleId(null);
        });
    },
    [client, runningScheduleId, t, toast],
  );

  return (
    <View style={styles.tabBody}>
      {isLoading ? (
        <ActivityIndicator style={styles.loader} color={tokens.inkSecondary} />
      ) : !schedules?.length ? (
        <SecondaryEmptyState
          icon="time-outline"
          title={t('agents:schedule.emptyTitle', 'No schedules yet')}
          description={t(
            'agents:schedule.emptyDescription',
            'Recurring or scheduled tasks configured for this agent appear here.',
          )}
        />
      ) : (
        <SecondarySection>
          {schedules.map((sched) => (
            <ScheduleItemRow
              key={sched.id}
              schedule={sched}
              running={runningScheduleId === sched.id}
              toggling={togglingScheduleId === sched.id}
              onToggleEnabled={handleToggleEnabled}
              onRunNow={handleRunNow}
            />
          ))}
        </SecondarySection>
      )}
    </View>
  );
});

/* ── Tab 4: Activity ──────────────────────────────────────────────────────── */

const SessionItemRow = memo(function SessionItemRow({
  session,
  onOpenTerminal,
}: {
  session: BotmuxSession;
  onOpenTerminal: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const state = session.state || session.status || 'active';
  const live = state !== 'closed' && state !== 'offline';
  const title = session.channelName
    ? `#${session.channelName}`
    : session.title || session.sessionId.slice(0, 10);

  const handlePress = useCallback(() => {
    onOpenTerminal(session.sessionId);
  }, [onOpenTerminal, session.sessionId]);

  return (
    <SecondaryRow
      icon="terminal-outline"
      title={title}
      subtitle={session.workingDir || session.sessionId}
      trailing={
        <BuzzBadge
          label={
            live
              ? t('agents:terminal.running', 'Running')
              : t('agents:terminal.ended', 'Ended')
          }
          tone={live ? 'success' : 'neutral'}
        />
      }
      onPress={handlePress}
    />
  );
});

const RecentMessageItemRow = memo(function RecentMessageItemRow({
  msg,
  onOpenMessage,
}: {
  msg: AgentRecentMessage;
  onOpenMessage: (channelId: string, messageId: string) => void;
}) {
  const { i18n } = useTranslation();
  const tokens = useSecondaryTokens();
  const preview = useMemo(() => stripMarkdownPreview(msg.content), [msg.content]);
  const timeLabel = useMemo(
    () => formatRelativeTime(msg.createdAt),
    [i18n.language, msg.createdAt],
  );

  const handlePress = useCallback(() => {
    onOpenMessage(msg.channelId, msg.id);
  }, [msg.channelId, msg.id, onOpenMessage]);

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.msgRow,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  return (
    <Pressable accessibilityRole="button" onPress={handlePress} style={pressableStyle}>
      <View style={styles.msgHeader}>
        <Text
          numberOfLines={1}
          style={[buzzTypography.caption, styles.msgChannel, dynamicStyles.inkSecondary]}
        >
          #{msg.channelName}
        </Text>
        <Text style={[buzzTypography.timestamp, dynamicStyles.inkSecondary]}>
          {timeLabel}
        </Text>
      </View>
      <Text
        numberOfLines={2}
        style={[buzzTypography.bodySmall, dynamicStyles.inkPrimary]}
      >
        {preview}
      </Text>
    </Pressable>
  );
});

const ActivityTab = memo(function ActivityTab({
  sessions,
  recentMessages,
  onOpenTerminal,
  onOpenMessage,
}: {
  sessions: readonly BotmuxSession[];
  recentMessages: readonly AgentRecentMessage[];
  onOpenTerminal: (sessionId: string) => void;
  onOpenMessage: (channelId: string, messageId: string) => void;
}) {
  const { t } = useTranslation();
  const visibleMessages = useMemo(
    () => recentMessages.slice(0, 15),
    [recentMessages],
  );

  return (
    <View style={styles.tabBody}>
      {sessions.length > 0 && (
        <SecondarySection
          title={t('agents:terminal.sessionsSection', {
            defaultValue: 'Terminal sessions · {count}',
            count: sessions.length,
          })}
          dividerInset={48}
        >
          {sessions.map((s) => (
            <SessionItemRow
              key={s.sessionId}
              session={s}
              onOpenTerminal={onOpenTerminal}
            />
          ))}
        </SecondarySection>
      )}

      {visibleMessages.length === 0 ? (
        <SecondaryEmptyState
          icon="pulse-outline"
          title={t('agents:activity.emptyTitle', 'No recent activity')}
          description={t(
            'agents:activity.emptyDescription',
            'Recent activity from this agent across channels will appear here.',
          )}
        />
      ) : (
        <SecondarySection
          title={t('agents:activity.recentMessagesSection', {
            defaultValue: 'Recent messages · {count}',
            count: recentMessages.length,
          })}
        >
          {visibleMessages.map((msg) => (
            <RecentMessageItemRow
              key={msg.id}
              msg={msg}
              onOpenMessage={onOpenMessage}
            />
          ))}
        </SecondarySection>
      )}
    </View>
  );
});

/* ── On-Demand Action Sheet ───────────────────────────────────────────────── */

const AgentActionSheet = memo(function AgentActionSheet({
  agentName,
  hasDetail,
  archived,
  onClose,
  onOpenManage,
  onCopyId,
  onToggleArchive,
}: {
  agentName: string;
  hasDetail: boolean;
  archived: boolean;
  onClose: () => void;
  onOpenManage: () => void;
  onCopyId: () => void;
  onToggleArchive: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleOpenManage = useCallback(() => {
    onClose();
    onOpenManage();
  }, [onClose, onOpenManage]);

  const handleCopyId = useCallback(() => {
    onClose();
    onCopyId();
  }, [onClose, onCopyId]);

  const handleToggleArchive = useCallback(() => {
    onClose();
    onToggleArchive();
  }, [onClose, onToggleArchive]);

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('agents:profile.closeMoreActions', 'Close more actions')}
      header={<SecondarySheetHeader title={agentName} onClose={onClose} />}
    >
      <View style={styles.sheetBody}>
        <SecondarySection inSheet>
          <SecondaryRow
            title={t('agents:profile.advancedSettings', 'Advanced')}
            icon="options-outline"
            onPress={handleOpenManage}
          />
          <SecondaryRow
            title={t('agents:profile.copyAgentId', 'Copy agent ID')}
            icon="copy-outline"
            showChevron={false}
            onPress={handleCopyId}
          />
          {hasDetail && (
            <SecondaryRow
              title={
                archived
                  ? t('agents:profile.restoreAgent', 'Restore agent')
                  : t('agents:profile.archiveAgent', 'Archive agent')
              }
              icon={archived ? 'refresh-outline' : 'archive-outline'}
              destructive={!archived}
              showChevron={false}
              onPress={handleToggleArchive}
            />
          )}
        </SecondarySection>
      </View>
    </BuzzBottomSheet>
  );
});

/* ── Screen Root ──────────────────────────────────────────────────────────── */

const AgentProfileScreen = memo(function AgentProfileScreen() {
  const { id, channelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const { t } = useTranslation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const tokens = useSecondaryTokens();
  const { currentUserId, serverUrl, activeOrgId } = useBubaiAuth();
  const { client, refreshBootstrap } = useBubaiActions();
  const participant = useBubaiParticipant(id);
  const copy = useCopyFeedback();
  const toast = useToast();

  const [tab, setTab] = useState<AgentTab>('overview');
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingField, setEditingField] = useState<OverviewEditField | null>(null);
  const [openingDm, setOpeningDm] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const queryKey = useMemo(
    () => ['agent-profile', serverUrl, activeOrgId, currentUserId, id] as const,
    [serverUrl, activeOrgId, currentUserId, id],
  );
  const details = useQuery({
    queryKey,
    queryFn: async () => (await client!.getAgentDetail(id, currentUserId)).agent,
    enabled: Boolean(client && id),
  });

  const schedulesQuery = useQuery({
    queryKey: ['agent-schedules', serverUrl, activeOrgId, id],
    queryFn: async () => (await client!.listAgentSchedules(id)).schedules,
    enabled: Boolean(client && id && tab === 'schedules'),
  });

  const fallbackParticipant = participant?.role === 'agent' ? participant : undefined;
  const detail: AgentDetail | undefined = details.data;
  const agentName =
    detail?.name ?? fallbackParticipant?.name ?? t('common:nav.agent');
  const agentAvatar = detail?.avatarUrl ?? fallbackParticipant?.avatarUrl;
  const agentStatus = detail?.status ?? fallbackParticipant?.status ?? 'offline';
  const agentCliId = detail?.cliId ?? fallbackParticipant?.cliId ?? 'gateway';
  const agentArchived = detail?.archived ?? fallbackParticipant?.archived ?? false;

  const primarySession = useMemo(() => {
    if (!detail?.sessions?.length) return undefined;
    if (channelId) {
      const match = detail.sessions.find((s) => s.channelId === channelId);
      if (match) return match;
    }
    return detail.sessions[0];
  }, [channelId, detail?.sessions]);

  const activityBadgeCount =
    (detail?.sessions?.length ?? 0) + (detail?.pendingAsks?.length ?? 0);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([
      details.refetch(),
      tab === 'schedules' ? schedulesQuery.refetch() : Promise.resolve(),
    ]).finally(() => {
      setRefreshing(false);
    });
  }, [details, schedulesQuery, tab]);

  const handleRetryDetails = useCallback(() => {
    void details.refetch();
  }, [details]);

  const handleOpenDm = useCallback(() => {
    if (!client || !id || openingDm) return;
    setOpeningDm(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    void client
      .openDm({
        userId: currentUserId,
        targetId: id,
        targetRole: 'agent',
        targetName: agentName,
      })
      .then((result) => {
        void refreshBootstrap();
        router.push({ pathname: '/channel/[id]', params: { id: result.channel.id } });
      })
      .catch((err) => {
        toast(
          t('agents:profile.openDmFailed', {
            defaultValue: 'Failed to open direct message: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => {
        setOpeningDm(false);
      });
  }, [agentName, client, currentUserId, id, openingDm, refreshBootstrap, router, t, toast]);

  const handleAgentSaved = useCallback(
    (updated: AgentDetail) => {
      queryClient.setQueryData(queryKey, updated);
      void refreshBootstrap();
    },
    [queryClient, queryKey, refreshBootstrap],
  );

  const handleToggleArchive = useCallback(() => {
    if (!client || !detail) return;
    const nextArchived = !detail.archived;
    const run = async () => {
      try {
        const { agent: updated } = await client.updateAgent(detail.id, {
          archived: nextArchived,
        });
        queryClient.setQueryData(queryKey, updated);
        void refreshBootstrap();
        toast(
          nextArchived
            ? t('agents:profile.archivedToast', 'Agent archived')
            : t('agents:profile.restoredToast', 'Agent restored'),
        );
      } catch (err) {
        toast(
          t('agents:profile.actionFailed', {
            defaultValue: 'Action failed: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    };
    if (nextArchived) {
      Alert.alert(
        t('agents:profile.archiveConfirmTitle', 'Archive this agent?'),
        t(
          'agents:profile.archiveConfirmBody',
          'Archived agents are hidden from the main list. Existing sessions remain intact and can be restored anytime.',
        ),
        [
          { text: t('common:actions.cancel'), style: 'cancel' },
          {
            text: t('agents:profile.archive', 'Archive'),
            style: 'destructive',
            onPress: () => void run(),
          },
        ],
      );
    } else {
      void run();
    }
  }, [client, detail, queryClient, queryKey, refreshBootstrap, t, toast]);

  const handleOpenTerminal = useCallback(
    (sessionId: string) => {
      const targetAgentId = detail?.id ?? id;
      router.push(
        `/terminal/${encodeURIComponent(sessionId)}?agentId=${encodeURIComponent(targetAgentId)}`,
      );
    },
    [detail?.id, id, router],
  );

  const handleOpenChannel = useCallback(
    (targetChannelId: string) => {
      router.push({ pathname: '/channel/[id]', params: { id: targetChannelId } });
    },
    [router],
  );

  const handleOpenMessage = useCallback(
    (targetChannelId: string, messageId: string) => {
      router.push({
        pathname: '/channel/[id]',
        params: { id: targetChannelId, messageId },
      });
    },
    [router],
  );

  const handleOpenManage = useCallback(() => {
    router.push({
      pathname: '/agent/manage/[id]',
      params: channelId ? { id, channelId } : { id },
    });
  }, [channelId, id, router]);

  const handleCopyId = useCallback(() => {
    copy(id, t('agents:profile.copiedAgentId', 'Agent ID copied'));
  }, [copy, id, t]);

  const handleOpenMenu = useCallback(() => setMenuOpen(true), []);
  const handleCloseMenu = useCallback(() => setMenuOpen(false), []);
  const handleEditField = useCallback((field: OverviewEditField) => {
    setEditingField(field);
  }, []);
  const handleCloseEdit = useCallback(() => setEditingField(null), []);

  const handleClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const tabOptions = useMemo<readonly SecondarySegmentOption<AgentTab>[]>(
    () => [
      {
        id: 'overview',
        label: t('agents:profile.tabs.overview', 'Overview'),
        testID: 'agent-tab-overview',
      },
      {
        id: 'channels',
        label: t('chat:channel.channels'),
        count: detail?.channels?.length || undefined,
        testID: 'agent-tab-channels',
      },
      {
        id: 'schedules',
        label: t('agents:schedule.title'),
        count: schedulesQuery.data?.length || undefined,
        testID: 'agent-tab-schedules',
      },
      {
        id: 'activity',
        label: t('common:nav.activity'),
        count: activityBadgeCount || undefined,
        testID: 'agent-tab-activity',
      },
    ],
    [activityBadgeCount, detail?.channels?.length, schedulesQuery.data?.length, t],
  );

  const rootStyle = useMemo(
    () => ({ backgroundColor: tokens.pageBg }),
    [tokens.pageBg],
  );

  return (
    <SafeAreaView style={[styles.root, rootStyle]} edges={['top', 'bottom']}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="back"
        leftTestID="agent-profile-back"
        onLeftPress={handleClose}
        actionIcon="ellipsis-horizontal"
        actionTestID="agent-manage"
        actionLabel={t('common:actions.more')}
        onAction={handleOpenMenu}
      />

      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={tokens.inkSecondary}
          />
        }
      >
        <AgentHero
          agentName={agentName}
          agentAvatar={agentAvatar}
          agentStatus={agentStatus}
          agentCliId={agentCliId}
          agentArchived={agentArchived}
          openingDm={openingDm}
          primarySessionId={primarySession?.sessionId}
          onOpenDm={handleOpenDm}
          onOpenTerminal={handleOpenTerminal}
          onOpenManage={handleOpenManage}
        />

        <SecondarySegmentedBar
          variant="underline"
          options={tabOptions}
          value={tab}
          onChange={setTab}
        />

        {!detail && details.isLoading ? (
          <ActivityIndicator style={styles.loader} color={tokens.inkSecondary} />
        ) : !detail && details.isError ? (
          <SecondaryEmptyState
            icon="alert-circle-outline"
            title={t(
              'agents:profile.loadFailedTitle',
              'Unable to load agent details',
            )}
            description={t('common:feedback.networkError')}
            actionLabel={t('common:actions.retry')}
            actionVariant="secondary"
            onAction={handleRetryDetails}
          />
        ) : null}

        {detail && tab === 'overview' && (
          <OverviewTab
            detail={detail}
            onEditField={handleEditField}
            onCopy={copy}
          />
        )}

        {detail && tab === 'channels' && (
          <ChannelsTab
            channels={detail.channels}
            onOpenChannel={handleOpenChannel}
            onOpenManage={handleOpenManage}
          />
        )}

        {detail && tab === 'schedules' && (
          <SchedulesTab
            schedules={schedulesQuery.data}
            isLoading={schedulesQuery.isLoading}
            client={client}
            onRefetch={schedulesQuery.refetch}
            toast={toast}
          />
        )}

        {detail && tab === 'activity' && (
          <ActivityTab
            sessions={detail.sessions}
            recentMessages={detail.recentMessages}
            onOpenTerminal={handleOpenTerminal}
            onOpenMessage={handleOpenMessage}
          />
        )}
      </ScrollView>

      {menuOpen && (
        <AgentActionSheet
          agentName={agentName}
          hasDetail={Boolean(detail)}
          archived={Boolean(detail?.archived)}
          onClose={handleCloseMenu}
          onOpenManage={handleOpenManage}
          onCopyId={handleCopyId}
          onToggleArchive={handleToggleArchive}
        />
      )}

      {Boolean(detail && editingField) && (
        <AgentOverviewEditSheet
          agentId={detail!.id}
          field={editingField!}
          initialValue={
            editingField === 'description'
              ? detail!.description ?? ''
              : detail!.systemPrompt ?? ''
          }
          client={client}
          onClose={handleCloseEdit}
          onSaved={handleAgentSaved}
          toast={toast}
        />
      )}
    </SafeAreaView>
  );
});

export default AgentProfileScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    paddingBottom: buzzGrid.xl,
  },
  hero: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xxs,
    paddingBottom: buzzGrid.xs,
    gap: 14,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  heroInfo: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  heroName: {
    flexShrink: 1,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  offlineDot: {
    opacity: 0.45,
  },
  metaSep: {
    opacity: 0.5,
  },
  cliTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: buzzRadii.xs,
    maxWidth: '60%',
  },
  cliTagText: {
    fontSize: 11,
    lineHeight: 14,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
  },
  heroActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  heroPrimaryBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: buzzRadii.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: buzzGrid.twelve,
  },
  heroSecondaryBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: buzzGrid.twelve,
  },
  tabBody: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    gap: buzzGrid.xs,
  },
  loader: {
    marginTop: 40,
  },
  channelPrefix: {
    width: 18,
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '600',
  },
  scheduleRow: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: 6,
  },
  scheduleTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  scheduleTitle: {
    flex: 1,
  },
  scheduleFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: buzzGrid.xxs,
    marginTop: 2,
  },
  monoSmall: {
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    fontSize: 12,
    lineHeight: 16,
    flexShrink: 1,
  },
  runBtn: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: buzzRadii.xs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  msgRow: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: 4,
  },
  msgHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: buzzGrid.xxs,
  },
  msgChannel: {
    fontWeight: '600',
    flex: 1,
  },
  sheetBody: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.xs,
    gap: buzzGrid.twelve,
  },
  sheetInput: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: buzzRadii.md,
  },
  sheetTextarea: {
    minHeight: 132,
    textAlignVertical: 'top',
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.82,
  },
});
