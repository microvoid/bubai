import type { MessageReminder } from '@bubai/chat-client';
import { buzzGrid, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { useLocale } from '@/i18n';
import { useBubaiActions, useBubaiAuth } from '@/store/BubaiProvider';
import type { ReminderTarget } from './ReminderPicker';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  useSecondaryTokens,
} from './SecondarySurface';

export function useReminders(active: boolean) {
  const { serverUrl, activeOrgId, currentUserId } = useBubaiAuth();
  const { client } = useBubaiActions();
  return useQuery({
    queryKey: ['reminders', serverUrl, activeOrgId, currentUserId],
    enabled: Boolean(active && client && currentUserId),
    queryFn: () => client!.listMessageReminders(currentUserId),
  });
}

export function useOpenReminder() {
  const router = useRouter();
  return useCallback(
    (r: ReminderTarget) =>
      router.push(
        r.threadId
          ? {
              pathname: '/thread/[channelId]/[rootId]',
              params: {
                channelId: r.channelId,
                rootId: r.threadId,
                messageId: r.messageId,
              },
            }
          : {
              pathname: '/channel/[id]',
              params: { id: r.channelId, messageId: r.messageId },
            },
      ),
    [router],
  );
}

const ReminderRow = memo(function ReminderRow({
  row,
  due,
  showDivider,
  onOpen,
  onReschedule,
}: {
  row: MessageReminder;
  due: boolean;
  showDivider: boolean;
  onOpen: (row: MessageReminder) => void;
  onReschedule: (row: MessageReminder) => void;
}) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const tokens = useSecondaryTokens();

  const handleOpen = useCallback(() => {
    onOpen(row);
  }, [onOpen, row]);

  const handleReschedule = useCallback(() => {
    onReschedule(row);
  }, [onReschedule, row]);

  const dueText = useMemo(
    () =>
      due
        ? t('chat:activity.reminderDue')
        : t('chat:activity.reminderAt', {
            time: new Date(row.dueAt).toLocaleString(locale),
          }),
    [due, locale, row.dueAt, t],
  );

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: due ? tokens.primaryFill : tokens.inkSecondary },
    }),
    [due, tokens.inkPrimary, tokens.inkSecondary, tokens.primaryFill, tokens.rowPressedBg],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.row,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  return (
    <View>
      {showDivider && <SecondaryDivider inset={48} />}
      <Pressable
        testID={`reminder-row-${row.messageId}`}
        accessibilityRole="button"
        onPress={handleOpen}
        onLongPress={handleReschedule}
        style={pressableStyle}
      >
        <Ionicons
          name={due ? 'notifications-outline' : 'time-outline'}
          size={20}
          color={due ? tokens.primaryFill : tokens.inkSecondary}
          style={styles.leadingIcon}
        />
        <View style={styles.textWrap}>
          <Text
            numberOfLines={2}
            style={[buzzTypography.body, dynamicStyles.inkPrimary]}
          >
            {row.preview || t('common:nav.reminder')}
          </Text>
          <Text
            numberOfLines={1}
            style={[buzzTypography.caption, styles.dueText, dynamicStyles.inkSecondary]}
          >
            {dueText}
          </Text>
        </View>
      </Pressable>
    </View>
  );
});

export const ActivityReminders = memo(function ActivityReminders({
  rows,
  loading,
  error,
  refresh,
  reschedule,
}: {
  rows: MessageReminder[];
  loading: boolean;
  error: boolean;
  refresh: () => Promise<unknown>;
  reschedule: (row: MessageReminder) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const open = useOpenReminder();
  const [now, setNow] = useState(Date.now);

  useFocusEffect(
    useCallback(() => {
      setNow(Date.now());
      void refresh();
    }, [refresh]),
  );

  const nextDue = rows.find((row) => row.dueAt > now)?.dueAt;
  useEffect(() => {
    if (!nextDue) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(2147483646, Math.max(1, nextDue - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [nextDue, now]);

  const handleRetry = useCallback(() => {
    void refresh();
  }, [refresh]);

  if (!rows.length) {
    if (loading) {
      return (
        <View style={styles.loaderWrap}>
          <ActivityIndicator color={tokens.inkSecondary} />
        </View>
      );
    }
    if (error) {
      return (
        <SecondaryEmptyState
          icon="alert-circle-outline"
          title={t(
            'chat:activity.remindersLoadFailed',
            'Failed to load reminders',
          )}
          description={t('common:feedback.networkError')}
          actionLabel={t('common:actions.retry')}
          actionVariant="secondary"
          onAction={handleRetry}
        />
      );
    }
    return (
      <SecondaryEmptyState
        icon="time-outline"
        title={t('chat:activity.noRemindersTitle', 'No reminders yet')}
        description={t(
          'chat:activity.noRemindersDescription',
          'Long-press a message to set a reminder, and it will appear here in chronological order.',
        )}
      />
    );
  }

  return (
    <View>
      {rows.map((row, index) => (
        <ReminderRow
          key={row.messageId}
          row={row}
          due={row.dueAt <= now}
          showDivider={index > 0}
          onOpen={open}
          onReschedule={reschedule}
        />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  loaderWrap: {
    paddingVertical: buzzGrid.xl,
    alignItems: 'center',
  },
  row: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
  },
  leadingIcon: {
    width: 20,
    textAlign: 'center',
  },
  textWrap: {
    flex: 1,
    gap: 3,
  },
  dueText: {
    fontVariant: ['tabular-nums'],
  },
});
