import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { AccessibilityInfo, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { WebView as WebViewType } from 'react-native-webview';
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

function localValue(date: Date) {
  const two = (n: number) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) + 'T' + two(date.getHours()) + ':' + two(date.getMinutes());
}

function CustomReminderTime({ save, busy, back }: { save: (time: number) => void; busy: boolean; back: () => void }) {
  const { colors, mode } = useBuzzTheme();
  const bounds = useMemo(() => {
    const now = new Date();
    const end = new Date(now);
    end.setFullYear(now.getFullYear() + 2);
    return { min: localValue(now), max: localValue(end), initial: localValue(new Date(reminderPresets(now)[3].dueAt)) };
  }, []);
  const [value, setValue] = useState(bounds.initial);
  const [pickerReady, setPickerReady] = useState(false);
  // The platform web view hosts only this local field. Its input opens the OS date/time picker.
  const WebView = useMemo(() => {
    try { return require('react-native-webview').WebView as typeof WebViewType; } catch { return null; }
  }, []);
  const html = useMemo(() => ({ html: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="${mode}"><body style="margin:0;background:${colors.surface};color:${colors.onSurface};font:16px -apple-system, sans-serif">
    <input aria-label="选择提醒时间" type="datetime-local" value="${bounds.initial}" min="${bounds.min}" max="${bounds.max}"
    style="display:block;margin-top:8px;padding:8px;font:inherit" oninput="window.ReactNativeWebView.postMessage(this.value)"><script>window.ReactNativeWebView.postMessage('ready')</script></body>` }), [bounds, colors, mode]);
  const date = new Date(value);
  const valid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) && localValue(date) === value && value <= bounds.max;
  return <View style={{ padding: 14 }}>
    <Pressable testID="reminder-back" accessibilityRole="button" onPress={back} disabled={busy} style={styles.row}>
      <Ionicons name="chevron-back" size={18} color={colors.onSurface} /><Text style={{ color: colors.onSurface }}>返回常用时间</Text>
    </Pressable>
    <Text style={{ color: colors.onSurfaceVariant, paddingVertical: 6 }}>提醒时间</Text>
    <View style={{ height: 58 }}>
      {WebView && <WebView source={html} originWhitelist={['*']} scrollEnabled={false}
        onShouldStartLoadWithRequest={request => request.url === 'about:blank' || request.url.startsWith('file://')}
        onMessage={event => {
          if (event.nativeEvent.data === 'ready') setPickerReady(true);
          else setValue(event.nativeEvent.data);
        }} style={{ backgroundColor: colors.surface }} />}
      {!pickerReady && <TextInput testID="reminder-custom-input" accessibilityLabel="选择提醒时间"
        placeholder="YYYY-MM-DD HH:mm" value={value.replace('T', ' ')}
        onChangeText={text => setValue(text.replace(' ', 'T'))}
        style={[StyleSheet.absoluteFill, { color: colors.onSurface, backgroundColor: colors.surface, paddingVertical: 8 }]} />}
    </View>
    <Pressable testID="reminder-confirm" accessibilityRole="button" disabled={!valid || busy} onPress={() => save(date.getTime())}
      style={[styles.row, { opacity: valid && !busy ? 1 : 0.5 }]}>
      <Text style={[styles.label, { color: colors.primary }]}>设置提醒</Text>
    </Pressable>
  </View>;
}

const styles = StyleSheet.create({
  title: { fontSize: 19, fontWeight: '600', paddingVertical: 14, paddingHorizontal: 12 },
  row: { minHeight: 48, paddingHorizontal: 14, flexDirection: 'row', gap: 14, alignItems: 'center' },
  label: { fontSize: 16 },
});
