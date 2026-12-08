import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { memo, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AccessibilityInfo, Pressable, StyleSheet, Text, View } from 'react-native';
import { LocalDateTimeField } from './LocalDateTimeField';
import { reminderPresets } from '@/services/activityViews';
import { useBubaiActions, useBubaiAuth } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export type ReminderTarget = { channelId: string; messageId: string; threadId?: string | null };

export const ReminderPicker = memo(function ReminderPicker({ target, close }: { target: ReminderTarget; close: () => void }) {
  const { t } = useTranslation();
  const { currentUserId, activeOrgId, serverUrl } = useBubaiAuth();
  const { client } = useBubaiActions();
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
      setError(t('chat:activity.reminderFutureRequired', 'Please select a future time'));
      return;
    }
    if (!client || busy) return;
    setBusy(true);
    setError('');
    try {
      await client.setMessageReminder(target.channelId, target.messageId, dueAt, currentUserId);
      await cache.invalidateQueries({ queryKey: ['reminders', serverUrl, activeOrgId, currentUserId] });
      AccessibilityInfo.announceForAccessibility(t('chat:activity.reminderSaved', 'Reminder saved'));
      setSaved(true);
    } catch {
      setError(t('chat:activity.reminderSaveFailed', 'Could not save reminder. Please try again.'));
      setBusy(false);
    }
  }
  if (saved) return <Text accessibilityRole="alert" style={[styles.title, { color: colors.onSurface }]}>{t('chat:activity.reminderSaved', 'Reminder saved')}</Text>;
  return <View accessibilityViewIsModal>
    <Text accessibilityRole="header" style={[styles.title, { color: colors.onSurface }]}>{t('chat:activity.remindMeTitle', 'Remind me about this message')}</Text>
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
        <Text style={[styles.label, { color: colors.onSurface }]}>{t('common:time.selectDateTime', 'Select date and time')}</Text>
      </Pressable>
    </>}
    {Boolean(error) && <Text accessibilityRole="alert" style={{ color: colors.error }}>{error}</Text>}
  </View>;
});

const CustomReminderTime = memo(function CustomReminderTime({ save, busy, back }: { save: (time: number) => void; busy: boolean; back: () => void }) {
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const [initial] = useState(() => reminderPresets(new Date())[3].dueAt);
  const [time, setTime] = useState<number | null>(initial);
  return <View style={{ padding: 14 }}>
    <Pressable testID="reminder-back" accessibilityRole="button" onPress={back} disabled={busy} style={styles.row}>
      <Ionicons name="chevron-back" size={18} color={colors.onSurface} /><Text style={{ color: colors.onSurface }}>{t('chat:activity.backToPresets', 'Back to presets')}</Text>
    </Pressable>
    <LocalDateTimeField label={t('chat:activity.reminderTimeLabel', 'Reminder time')} initial={initial} onChange={setTime} />
    <Pressable testID="reminder-confirm" accessibilityRole="button" disabled={time == null || busy} onPress={() => time != null && save(time)}
      style={[styles.row, { opacity: time != null && !busy ? 1 : 0.5 }]}>
      <Text style={[styles.label, { color: colors.primary }]}>{t('chat:activity.setReminder', 'Set reminder')}</Text>
    </Pressable>
  </View>;
});

const styles = StyleSheet.create({
  title: { fontSize: 19, fontWeight: '600', paddingVertical: 14, paddingHorizontal: 12 },
  row: { minHeight: 48, paddingHorizontal: 14, flexDirection: 'row', gap: 14, alignItems: 'center' },
  label: { fontSize: 16 },
});
