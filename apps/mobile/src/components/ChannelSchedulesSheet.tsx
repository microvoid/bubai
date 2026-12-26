import {
  describeSchedule,
  formatNextRunLabel,
  formatScheduleDateTime,
  getScheduleStatus,
  type AgentSchedule,
  type BubaiClient,
  type Participant,
} from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { useLocale } from '@/i18n';
import {
  SecondaryEmptyState,
  SecondarySection,
  useSecondaryTokens,
} from './SecondarySurface';

export interface ChannelSchedulesSheetProps {
  schedules: AgentSchedule[];
  loading: boolean;
  error?: string | null;
  participants: Participant[];
  client: BubaiClient;
  onRefresh: () => Promise<void>;
  onToast: (message: string) => void;
}

const ACTION_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;

const ScheduleRow = memo(function ScheduleRow({
  schedule,
  botName,
  disabled,
  onToggle,
  onRunNow,
  onDelete,
}: {
  schedule: AgentSchedule;
  botName: string;
  disabled: boolean;
  onToggle: (id: string, next: boolean) => void;
  onRunNow: (id: string) => void;
  onDelete: (schedule: AgentSchedule) => void;
}) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const tokens = useSecondaryTokens();
  const status = getScheduleStatus(schedule, undefined, locale);

  const metaLine = useMemo(() => {
    const parts = [status.label, describeSchedule(schedule, locale)];
    if (schedule.enabled) {
      parts.push(
        formatNextRunLabel(schedule.nextRunAt, schedule.timezone, locale),
      );
    }
    if (schedule.expiresAt) {
      parts.push(
        t('agents:schedule.expiresAt', {
          defaultValue: 'Expires {time}',
          time: formatScheduleDateTime(
            schedule.expiresAt,
            schedule.timezone,
            locale,
          ),
        }),
      );
    }
    parts.push(
      schedule.maxRuns !== null
        ? t('agents:schedule.runCountWithMax', {
            defaultValue: 'Runs: {count}/{max}',
            count: schedule.runCount,
            max: schedule.maxRuns,
          })
        : t('agents:schedule.runCount', {
            defaultValue: 'Runs: {count}',
            count: schedule.runCount,
          }),
    );
    parts.push(`@${botName}`);
    return parts.join(' · ');
  }, [botName, locale, schedule, status.label, t]);

  const handleToggle = useCallback(
    (next: boolean) => {
      onToggle(schedule.id, next);
    },
    [onToggle, schedule.id],
  );

  const handleRunNow = useCallback(() => {
    onRunNow(schedule.id);
  }, [onRunNow, schedule.id]);

  const handleDelete = useCallback(() => {
    onDelete(schedule);
  }, [onDelete, schedule]);

  const dynamicStyles = useMemo(
    () => ({
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      dangerInk: { color: tokens.dangerInk },
      btnPressed: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.dangerInk, tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const actionBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.actionBtn,
      pressed && !disabled && dynamicStyles.btnPressed,
      disabled && styles.disabled,
    ],
    [disabled, dynamicStyles.btnPressed],
  );

  return (
    <View
      style={[
        styles.row,
        !schedule.enabled && schedule.lastRunStatus !== 'running' && styles.rowPaused,
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.titleCol}>
          <Text
            numberOfLines={2}
            style={[buzzTypography.titleSmall, dynamicStyles.inkPrimary]}
          >
            {schedule.title || schedule.prompt}
          </Text>
          {Boolean(schedule.title) && (
            <Text
              numberOfLines={2}
              style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}
            >
              {schedule.prompt}
            </Text>
          )}
        </View>
        <Switch
          accessibilityLabel={
            schedule.enabled
              ? t('agents:schedule.pauseLabel', 'Pause schedule')
              : t('agents:schedule.resumeLabel', 'Resume schedule')
          }
          value={schedule.enabled}
          disabled={disabled}
          onValueChange={handleToggle}
        />
      </View>

      <Text
        numberOfLines={2}
        style={[buzzTypography.caption, styles.metaLine, dynamicStyles.inkSecondary]}
      >
        {metaLine}
      </Text>

      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(
            'agents:schedule.runNowLabel',
            'Run schedule now',
          )}
          disabled={disabled}
          hitSlop={ACTION_HIT_SLOP}
          onPress={handleRunNow}
          style={actionBtnStyle}
        >
          <Text style={[buzzTypography.label, dynamicStyles.inkPrimary]}>
            {t('agents:schedule.runNow', 'Run now')}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(
            'agents:schedule.deleteLabel',
            'Delete schedule',
          )}
          disabled={disabled}
          hitSlop={ACTION_HIT_SLOP}
          onPress={handleDelete}
          style={actionBtnStyle}
        >
          <Text style={[buzzTypography.label, dynamicStyles.dangerInk]}>
            {t('common:actions.delete')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

export const ChannelSchedulesSheet = memo(function ChannelSchedulesSheet({
  schedules,
  loading,
  error,
  participants,
  client,
  onRefresh,
  onToast,
}: ChannelSchedulesSheetProps) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [busyId, setBusyId] = useState<string | null>(null);

  const participantNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (let i = 0; i < participants.length; i += 1) {
      map.set(participants[i].id, participants[i].name);
    }
    return map;
  }, [participants]);

  const runAction = useCallback(
    async (id: string, fn: () => Promise<void>) => {
      if (busyId) return;
      setBusyId(id);
      try {
        await fn();
        await onRefresh();
      } catch (err) {
        onToast(
          t('common:feedback.actionFailed', {
            defaultValue: 'Action failed: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setBusyId(null);
      }
    },
    [busyId, onRefresh, onToast, t],
  );

  const handleToggle = useCallback(
    (id: string, next: boolean) => {
      void runAction(id, async () => {
        await client.updateSchedule(id, { enabled: next });
      });
    },
    [client, runAction],
  );

  const handleRunNow = useCallback(
    (id: string) => {
      void runAction(id, async () => {
        await client.runScheduleNow(id);
        onToast(t('agents:schedule.runTriggered', 'Triggered immediate run'));
      });
    },
    [client, onToast, runAction, t],
  );

  const handleDelete = useCallback(
    (schedule: AgentSchedule) => {
      Alert.alert(
        t('agents:schedule.deleteConfirmTitle', 'Delete schedule?'),
        t('agents:schedule.deleteConfirmMessage', {
          defaultValue: 'Delete "{name}"?',
          name: schedule.title || schedule.prompt.slice(0, 24),
        }),
        [
          { text: t('common:actions.cancel'), style: 'cancel' },
          {
            text: t('common:actions.delete'),
            style: 'destructive',
            onPress: () =>
              void runAction(schedule.id, async () => {
                await client.deleteSchedule(schedule.id);
              }),
          },
        ],
      );
    },
    [client, runAction, t],
  );

  const handleRefresh = useCallback(() => {
    void onRefresh();
  }, [onRefresh]);

  const dynamicStyles = useMemo(
    () => ({
      errorBanner: { backgroundColor: tokens.dangerBg },
      errorText: { color: tokens.dangerInk },
      retryText: { color: tokens.primaryFill },
    }),
    [tokens.dangerBg, tokens.dangerInk, tokens.primaryFill],
  );

  if (loading && schedules.length === 0) {
    return (
      <View style={styles.loaderWrap}>
        <ActivityIndicator color={tokens.inkSecondary} />
      </View>
    );
  }

  if (error && schedules.length === 0) {
    return (
      <SecondaryEmptyState
        icon="alert-circle-outline"
        title={t('agents:schedule.loadFailed', 'Failed to load schedules')}
        description={error}
        actionLabel={t('common:actions.retry')}
        actionVariant="secondary"
        onAction={handleRefresh}
      />
    );
  }

  if (schedules.length === 0) {
    return (
      <SecondaryEmptyState
        icon="time-outline"
        title={t('agents:schedule.emptyTitle', 'No schedules yet')}
        description={t(
          'agents:schedule.emptyDescription',
          'Mention an agent in the channel to set up a recurring task, or create one on the web.',
        )}
      />
    );
  }

  return (
    <View style={styles.list}>
      {Boolean(error) && (
        <View style={[styles.errorBanner, dynamicStyles.errorBanner]}>
          <Text
            style={[
              buzzTypography.bodySmall,
              styles.errorMessage,
              dynamicStyles.errorText,
            ]}
          >
            {t('agents:schedule.syncFailed', {
              defaultValue: 'Sync failed: {reason}',
              reason: error,
            })}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(
              'agents:schedule.retryLoadLabel',
              'Retry loading schedules',
            )}
            onPress={handleRefresh}
            style={styles.retryBtn}
          >
            <Text style={[buzzTypography.label, dynamicStyles.retryText]}>
              {t('common:actions.retry')}
            </Text>
          </Pressable>
        </View>
      )}

      <SecondarySection inSheet>
        {[...schedules]
          .sort((a, b) => Number(b.lastRunStatus === 'running') - Number(a.lastRunStatus === 'running'))
          .map((schedule) => (
            <ScheduleRow
              key={schedule.id}
              schedule={schedule}
              botName={participantNameMap.get(schedule.botId) ?? schedule.botId}
              disabled={busyId === schedule.id}
              onToggle={handleToggle}
              onRunNow={handleRunNow}
              onDelete={handleDelete}
            />
          ))}
      </SecondarySection>
    </View>
  );
});

const styles = StyleSheet.create({
  loaderWrap: {
    paddingVertical: buzzGrid.lg,
    alignItems: 'center',
  },
  list: {
    gap: buzzGrid.twelve,
  },
  errorBanner: {
    minHeight: 44,
    borderRadius: buzzRadii.md,
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: buzzGrid.xxs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  errorMessage: {
    flex: 1,
  },
  retryBtn: {
    minHeight: 44,
    paddingHorizontal: buzzGrid.xxs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaLine: {
    fontVariant: ['tabular-nums'],
  },
  row: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: buzzGrid.xxs,
  },
  rowPaused: {
    opacity: 0.72,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: buzzGrid.twelve,
  },
  titleCol: {
    flex: 1,
    gap: 3,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: buzzGrid.xxs,
    marginTop: 2,
  },
  actionBtn: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.45,
  },
});
