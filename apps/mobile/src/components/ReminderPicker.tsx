import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Pressable, StyleSheet, Text, View } from 'react-native';
import { LocalDateTimeField } from './LocalDateTimeField';
import { reminderPresets } from '@/services/activityViews';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export type ReminderTarget = { channelId: string; messageId: string; threadId?: string | null };

export function ReminderPicker({ target, close }: { target: ReminderTarget; close: () => void }) {
  const { client, currentUserId, activeOrgId, serverUrl } = useBubai();
  const { colors } = useBuzzTheme();
  const cache = useQueryClient();
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(close, 850);
    return () => clearTimeout(timer);
  }, [saved, close]);
  async function save(dueAt: number) {
    if (!Number.isFinite(dueAt) || dueAt <= Date.now()) {
      setError('请选择将来的时间');
      return;
    }
    if (!client || busy) return;
    setBusy(true);
    setError('');
    try {
      await client.setMessageReminder(target.channelId, target.messageId, dueAt, currentUserId);
      await cache.invalidateQueries({ queryKey: ['reminders', serverUrl, activeOrgId, currentUserId] });
      AccessibilityInfo.announceForAccessibility('提醒时间已保存');
      setSaved(true);
    } catch {
      setError('提醒未保存，请重试');
      setBusy(false);
    }
  }
  if (saved) return <Text accessibilityRole="alert" style={[styles.title, { color: colors.onSurface }]}>提醒时间已保存</Text>;
  return <View accessibilityViewIsModal>
    <Text accessibilityRole="header" style={[styles.title, { color: colors.onSurface }]}>提醒我查看这条消息</Text>
    {custom ? <CustomReminderTime busy={busy} save={save} back={() => { setCustom(false); setError(''); }} /> : <>
      {reminderPresets(new Date()).map(({ label }, index) => (
        <Pressable key={label} testID={'reminder-preset-' + index} disabled={busy} accessibilityRole="button"
          onPress={() => void save(reminderPresets(new Date())[index].dueAt)} style={styles.row}>
          <Ionicons name="time-outline" color={colors.onSurface} size={21} />
          <Text style={[styles.label, { color: colors.onSurface }]}>{label}</Text>
        </Pressable>
      ))}
      <Pressable testID="reminder-custom" disabled={busy} accessibilityRole="button" onPress={() => setCustom(true)} style={styles.row}>
        <Ionicons name="calendar-outline" color={colors.onSurface} size={21} />
        <Text style={[styles.label, { color: colors.onSurface }]}>选择日期和时间</Text>
      </Pressable>
    </>}
    {Boolean(error) && <Text accessibilityRole="alert" style={{ color: colors.error }}>{error}</Text>}
  </View>;
}

function CustomReminderTime({ save, busy, back }: { save: (time: number) => void; busy: boolean; back: () => void }) {
  const { colors } = useBuzzTheme();
  const [initial] = useState(() => reminderPresets(new Date())[3].dueAt);
  const [time, setTime] = useState<number | null>(initial);
  return <View style={{ padding: 14 }}>
    <Pressable testID="reminder-back" accessibilityRole="button" onPress={back} disabled={busy} style={styles.row}>
      <Ionicons name="chevron-back" size={18} color={colors.onSurface} /><Text style={{ color: colors.onSurface }}>返回常用时间</Text>
    </Pressable>
    <LocalDateTimeField label="提醒时间" initial={initial} onChange={setTime} />
    <Pressable testID="reminder-confirm" accessibilityRole="button" disabled={time == null || busy} onPress={() => time != null && save(time)}
      style={[styles.row, { opacity: time != null && !busy ? 1 : 0.5 }]}>
      <Text style={[styles.label, { color: colors.primary }]}>设置提醒</Text>
    </Pressable>
  </View>;
}

const styles = StyleSheet.create({
  title: { fontSize: 19, fontWeight: '600', paddingVertical: 14, paddingHorizontal: 12 },
  row: { minHeight: 48, paddingHorizontal: 14, flexDirection: 'row', gap: 14, alignItems: 'center' },
  label: { fontSize: 16 },
});
