import type { AgentSchedule, BubaiClient, Participant } from '@buzz-botmux/chat-client';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import React, { useState } from 'react';
import { Alert, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';

export interface ChannelSchedulesSheetProps {
  schedules: AgentSchedule[];
  loading: boolean;
  participants: Participant[];
  client: BubaiClient;
  onRefresh: () => Promise<void>;
  onToast: (message: string) => void;
}

function describeScheduleBrief(schedule: AgentSchedule): string {
  if (schedule.scheduleKind === 'cron' && schedule.cronExpr) {
    return `Cron ${schedule.cronExpr}${schedule.timezone ? ` (${schedule.timezone})` : ''}`;
  }
  if (schedule.scheduleKind === 'once') {
    if (schedule.runAt) {
      const d = new Date(schedule.runAt);
      if (!Number.isNaN(d.getTime())) {
        return `单次 ${d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
      }
    }
    return '单次提醒';
  }
  const sec = schedule.intervalSec;
  if (sec % 86400 === 0) return `每 ${sec / 86400} 天`;
  if (sec % 3600 === 0) return `每 ${sec / 3600} 小时`;
  if (sec % 60 === 0) return `每 ${sec / 60} 分钟`;
  return `每 ${sec} 秒`;
}

function formatNextRun(iso: string | null): string {
  if (!iso) return '无下次执行';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `下次 ${d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
}

function statusText(schedule: AgentSchedule): string {
  if (schedule.consecutiveFailures >= 3 && !schedule.enabled) return '连续失败';
  if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns && !schedule.enabled) return '已完成';
  return schedule.enabled ? '运行中' : '已暂停';
}

export function ChannelSchedulesSheet({
  schedules,
  loading,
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
    } catch (error) {
      onToast(`操作失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusyId(null);
    }
  };

  if (loading && schedules.length === 0) {
    return <Text style={{ color: colors.onSurfaceVariant }}>加载定时任务中…</Text>;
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
      {schedules.map((schedule) => {
        const botName = participants.find((p) => p.id === schedule.botId)?.name ?? schedule.botId;
        const disabled = busyId === schedule.id;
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
              {statusText(schedule)} · {describeScheduleBrief(schedule)}
              {schedule.enabled ? ` · ${formatNextRun(schedule.nextRunAt)}` : ''} · 已执行 {schedule.runCount}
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
  empty: { gap: 6, paddingVertical: 8 },
  list: { gap: 12 },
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
