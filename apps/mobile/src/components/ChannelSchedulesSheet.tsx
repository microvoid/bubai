import {
  describeSchedule,
  formatNextRunLabel,
  formatScheduleDateTime,
  getScheduleStatus,
  type AgentSchedule,
  type BubaiClient,
  type Participant,
} from '@buzz-botmux/chat-client';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import React, { useState } from 'react';
import { Alert, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';

export interface ChannelSchedulesSheetProps {
  schedules: AgentSchedule[];
  loading: boolean;
  error?: string | null;
  participants: Participant[];
  client: BubaiClient;
  onRefresh: () => Promise<void>;
  onToast: (message: string) => void;
}

export function ChannelSchedulesSheet({
  schedules,
  loading,
  error,
  participants,
  client,
  onRefresh,
  onToast,
}: ChannelSchedulesSheetProps) {
  const { colors } = useBuzzTheme();
  const [busyId, setBusyId] = useState<string | null>(null);

  const runAction = async (id: string, fn: () => Promise<void>) => {
    if (busyId) return;
    setBusyId(id);
    try {
      await fn();
      await onRefresh();
    } catch (err) {
      onToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  if (loading && schedules.length === 0) {
    return <Text style={{ color: colors.onSurfaceVariant }}>加载定时任务中…</Text>;
  }

  if (error && schedules.length === 0) {
    return (
      <View style={styles.empty}>
        <Text style={[buzzTypography.body, { color: colors.error }]}>加载定时任务失败：{error}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重试加载定时任务"
          onPress={() => void onRefresh()}
          style={({ pressed }) => [
            styles.actionBtn,
            { alignSelf: 'flex-start', borderColor: colors.outlineVariant, opacity: pressed ? 0.65 : 1 },
          ]}
        >
          <Text style={[buzzTypography.bodySmall, { color: colors.onSurface }]}>重试</Text>
        </Pressable>
      </View>
    );
  }

  if (schedules.length === 0) {
    return (
      <View style={styles.empty}>
        <Text style={[buzzTypography.body, { color: colors.onSurfaceVariant }]}>暂无定时任务</Text>
        <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
          可在频道里直接 @智能体 设定周期任务，或在 Web 端新建。
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.list}>
      {!!error && (
        <View style={styles.errorBanner}>
          <Text style={[buzzTypography.bodySmall, { color: colors.error, flex: 1 }]}>
            同步失败：{error}
          </Text>
          <Pressable onPress={() => void onRefresh()}>
            <Text style={[buzzTypography.bodySmall, { color: colors.primary }]}>重试</Text>
          </Pressable>
        </View>
      )}
      {schedules.map((schedule) => {
        const botName = participants.find((p) => p.id === schedule.botId)?.name ?? schedule.botId;
        const disabled = busyId === schedule.id;
        const status = getScheduleStatus(schedule);
        return (
          <View
            key={schedule.id}
            style={[
              styles.card,
              {
                backgroundColor: colors.surfaceContainerHigh,
                borderColor: colors.outlineVariant,
                opacity: schedule.enabled ? 1 : 0.72,
              },
            ]}
          >
            <View style={styles.topRow}>
              <View style={styles.titleCol}>
                <Text
                  numberOfLines={2}
                  style={[buzzTypography.label, { color: colors.onSurface }]}
                >
                  {schedule.title || schedule.prompt}
                </Text>
                {!!schedule.title && (
                  <Text
                    numberOfLines={2}
                    style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}
                  >
                    {schedule.prompt}
                  </Text>
                )}
              </View>
              <Switch
                accessibilityLabel={schedule.enabled ? '暂停定时任务' : '恢复定时任务'}
                value={schedule.enabled}
                disabled={disabled}
                onValueChange={(next) =>
                  void runAction(schedule.id, async () => {
                    await client.updateSchedule(schedule.id, { enabled: next });
                  })
                }
              />
            </View>

            <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
              {status.label} · {describeSchedule(schedule)}
              {schedule.enabled ? ` · ${formatNextRunLabel(schedule.nextRunAt, schedule.timezone)}` : ''}
              {schedule.expiresAt ? ` · 到期 ${formatScheduleDateTime(schedule.expiresAt, schedule.timezone)}` : ''}
              {' · '}已执行 {schedule.runCount}
              {schedule.maxRuns !== null ? `/${schedule.maxRuns}` : ''} 次 · @{botName}
            </Text>

            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="立即运行定时任务"
                disabled={disabled}
                onPress={() =>
                  void runAction(schedule.id, async () => {
                    await client.runScheduleNow(schedule.id);
                    onToast('已触发立即运行');
                  })
                }
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderColor: colors.outlineVariant,
                    opacity: disabled ? 0.45 : pressed ? 0.65 : 1,
                  },
                ]}
              >
                <Text style={[buzzTypography.bodySmall, { color: colors.onSurface }]}>立即运行</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="删除定时任务"
                disabled={disabled}
                onPress={() =>
                  Alert.alert(
                    '删除定时任务？',
                    `确定删除「${schedule.title || schedule.prompt.slice(0, 24)}」吗？`,
                    [
                      { text: '取消' },
                      {
                        text: '删除',
                        style: 'destructive',
                        onPress: () =>
                          void runAction(schedule.id, async () => {
                            await client.deleteSchedule(schedule.id);
                          }),
                      },
                    ],
                  )
                }
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderColor: colors.outlineVariant,
                    opacity: disabled ? 0.45 : pressed ? 0.65 : 1,
                  },
                ]}
              >
                <Text style={[buzzTypography.bodySmall, { color: colors.error }]}>删除</Text>
              </Pressable>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  empty: { gap: 8, paddingVertical: 8 },
  list: { gap: 12 },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 4,
  },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  titleCol: { flex: 1, gap: 4 },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  actionBtn: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
});
